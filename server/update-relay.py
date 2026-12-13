"""Ubuntu 手机终端更新墨游 relay。只处理本机 8787 上唯一可确认的服务。"""
import fcntl
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import time

VERSION = "1.0.3"
COMMIT = "56fbcd26cf9db0629907354bb7b057ce60ed6859"
FILES = {
    "vertex-policy.mjs": "50789ad085cba4a1eb57a772e772eef49476c62e1b5244e77a46b544c257aa3f",
    "relay.mjs": "3c45ae429576de7f7f223506f5b772ea3c74e6c342400314e681418eca2070fb",
}


def run(*args, timeout=45):
    return subprocess.check_output(args, timeout=timeout, text=True).strip()


def health():
    try:
        data = json.loads(run("curl", "-q", "--noproxy", "*", "-fs", "--max-time", "2",
                              "http://127.0.0.1:8787/health"))
        if data.get("ok") is True:
            return data.get("version")
    except (ValueError, subprocess.SubprocessError):
        pass
    return None


def docker_service():
    if not shutil.which("docker"):
        return None
    try:
        ids = run("docker", "ps", "-q", "--filter", "publish=8787").split()
    except subprocess.SubprocessError:
        return None
    matches = []
    for cid in ids:
        # 只取入口参数、目录、端口和挂载，不输出容器环境变量。
        fmt = "[{{json .Args}},{{json .Config.WorkingDir}},{{json .NetworkSettings.Ports}},{{json .Mounts}}]"
        args, cwd, ports, mounts = json.loads(run("docker", "inspect", "-f", fmt, cid))
        if not any(p["HostPort"] == "8787" for p in ports.get("8787/tcp") or []):
            continue
        for arg in args:
            if Path(arg).name != "relay.mjs":
                continue
            script = Path(cwd or "/") / arg
            for mount in mounts:
                if mount["Type"] == "bind" and Path(mount["Destination"]) == script.parent:
                    matches.append((Path(mount["Source"]), ["docker", "restart", cid]))
    if len(matches) > 1:
        raise RuntimeError("检测到多个 relay 容器，已停止")
    return matches[0] if matches else None


def host_service():
    # 限定为实际监听 8787 的进程，避免更新闲置的仓库副本。
    sockets = set()
    for table in [Path("/proc/net/tcp"), Path("/proc/net/tcp6")]:
        if table.exists():
            for line in table.read_text().splitlines()[1:]:
                cols = line.split()
                if cols[3] == "0A" and int(cols[1].split(":")[-1], 16) == 8787:
                    sockets.add("socket:[%s]" % cols[9])
    matches = []
    for proc in Path("/proc").glob("[0-9]*"):
        try:
            if not (proc / "comm").read_text().startswith(("node", "PM2")):
                continue
            if not any(os.readlink(fd) in sockets for fd in (proc / "fd").iterdir()):
                continue
            args = (proc / "cmdline").read_bytes().decode(errors="replace").split("\0")
            group = (proc / "cgroup").read_text().splitlines()
            cwd = (proc / "cwd").resolve(strict=True)
        except OSError:
            continue
        for line in group:
            unit = line.rsplit("/", 1)[-1]
            if not unit.endswith(".service") or unit.startswith("pm2-"):
                continue
            for arg in args[1:]:
                if Path(arg).name == "relay.mjs" and run("systemctl", "show", "-p", "MainPID",
                                                        "--value", unit) == proc.name:
                    matches.append(((cwd / arg).parent, ["systemctl", "restart", unit]))
                    break
        pm_home = Path(os.environ.get("PM2_HOME", Path.home() / ".pm2"))
        if (pm_home / "rpc.sock").is_socket() and shutil.which("pm2"):
            for item in json.loads(run("pm2", "jlist")):
                script = Path(item["pm2_env"].get("pm_exec_path", ""))
                if str(item["pid"]) == proc.name and script.is_absolute() and script.name == "relay.mjs":
                    matches.append((script.parent, ["pm2", "restart", str(int(item["pm_id"]))]))
    if len(matches) != 1:
        raise RuntimeError("无法唯一确认 8787 上的 Docker、systemd 或当前用户的 PM2 任务，未改动文件")
    return matches[0]


def download(work):
    for name, expected in FILES.items():
        dest = work / name
        url = f"https://raw.githubusercontent.com/YL2C/moyu/{COMMIT}/server/{name}"
        run("curl", "-q", "--proto", "=https", "-fsSL", "--retry", "2", "--max-time", "20",
            "-o", str(dest), url, timeout=75)
        if hashlib.sha256(dest.read_bytes()).hexdigest() != expected:
            raise RuntimeError(name + " 校验失败，未改动服务")


def restart(command, expected):
    run(*command, timeout=60)
    for _ in range(20):
        time.sleep(1)
        if health() == expected:
            return
    raise RuntimeError("重启后的 /health 未返回 " + expected)


def update(folder, command, old, backups):
    folder = folder.resolve(strict=True)
    print("已定位", folder / "relay.mjs", "服务管理方式", command[0], flush=True)
    if not (folder / "relay.mjs").is_file():
        raise RuntimeError("未找到运行文件")
    for name in FILES:
        path = folder / name
        if path.is_symlink() or (path.exists() and not path.is_file()):
            raise RuntimeError("遇到特殊文件，停止更新")
    with tempfile.TemporaryDirectory(dir=folder, prefix=".moyu-stage-") as tmp:
        work = Path(tmp)
        download(work)
        backup = Path(tempfile.mkdtemp(dir=backups, prefix="moyu-relay-"))
        print("两份下载已校验，原文件备份在", backup, flush=True)
        for name in FILES:
            path = folder / name
            if path.exists():
                shutil.copy2(path, backup / name)
                shutil.copy2(path, work / ("old-" + name))
                st = path.stat()
                os.chown(work / ("old-" + name), st.st_uid, st.st_gid)
            (work / name).chmod(0o644)
        if health() != old:
            raise RuntimeError("服务状态已变化，停止更新")
        changed = []
        try:
            for name in FILES:
                os.replace(work / name, folder / name)
                changed.append(name)
            restart(command, VERSION)
        except (Exception, KeyboardInterrupt):
            print("未通过验证，正在恢复旧文件", flush=True)
            for name in reversed(changed):
                original = work / ("old-" + name)
                if original.exists():
                    os.replace(original, folder / name)
                else:
                    (folder / name).unlink()
            restart(command, old)
            print("已恢复原版本", old)
            raise
        print("更新成功 /health  ok=true  version=" + VERSION)


def main():
    if os.geteuid() != 0:
        raise RuntimeError("请在 Ubuntu 的 root 终端运行")
    with open("/run/moyu-relay-update.lock", "a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        old = health()
        if old == VERSION:
            print("无需更新 /health  ok=true  version=" + VERSION)
            return
        if old not in ("1.0.0", "1.0.1", "1.0.2"):
            raise RuntimeError("未发现健康的 relay 1.0.0、1.0.1 或 1.0.2，未改动服务")
        folder, command = docker_service() or host_service()
        backups = Path("/var/backups")
        backups.mkdir(exist_ok=True)
        update(folder, command, old, backups)


if __name__ == "__main__":
    try:
        main()
    except Exception as error:
        sys.exit("更新停止  " + str(error))
