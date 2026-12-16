// 墨游 · 设置：连接、默认规则、阅读、备份

import { db, exportAll, importData, storageInfo } from '../db.js';
import { isMigrationFile } from '../migration.js';
import { el, uid, toast, sheet, saveFile, pickFile, pickRawFile, APP_VERSION, promptText } from '../util.js';
import { readPwaStatus } from '../pwa-update.js';
import { getConnections, getDefaultConnId, setDefaultConnId, getMemoryConnId, setMemoryConnId, canUseMemoryConnection, getDefaultRules, getPrefs, setPrefs, connLabel, go, getModules, saveModules, modulesFromMarkdown, modulesToMarkdown, isReadingColor, DEFAULT_PREFS, READING_THEMES, READING_DIMENSIONS, readingTheme, readingDimension } from '../state.js';
import { listReadingFonts, importReadingFont, deleteReadingFont } from '../reading-fonts.js';
import { FORMAT_LABEL, normalizeUrl, guessFormat, testConnection, listModels } from '../api.js';
import { canCheckFlexTools, checkFlexTools } from '../flex-tool-check.js';
import { sameVertexModel } from '../vertex-routes.js';
import { parseServiceAccount } from '../vertex.js';
import { getRelay, saveRelay, testRelay } from '../relay.js';
import { DEFAULT_RULES } from '../prompt.js';
import { getMonthSpend, getBudget, setBudget, fmtTokens, CUR, priceLabel } from '../cost.js';
import { getTemplates, saveTemplates, getBase, saveBase, DEFAULT_BASE, builtinTemplates, newTemplate, SCOPES } from '../fanwai.js';
import { detectKind, getPacks, deleteGlobalPack, KIND_LABEL, readTavernFile } from '../tavern.js';
import { importFlow, importTavernResult } from './packs-ui.js';
import { openWordImport } from './word-import.js';
import { migrationControls, openMigrationDialog } from './migration.js';
import { cloudBackupControls } from './cloud-backup.js';
import { rulePanel, collapseSettings, editRuleModule } from './rules-ui.js';
import { importMarkdownPack, importRuleJsonPack, ruleJsonEntries, groupModules, deleteModules, undoModuleDelete, undoWordImport, WORD_IMPORT_UNDO } from '../rules.js';

async function importRuleFile(onImported) {
  const file = await pickRawFile('.docx,.md,.markdown,.txt,.json,application/vnd.openxmlformats-officedocument.wordprocessingml.document,text/markdown,text/plain,application/json');
  if (!file) return;
  const filename = file.name;
  if (/\.docx$/i.test(filename)) return openWordImport({ file, onImported });
  try {
    const stem = filename.replace(/\.(md|markdown|txt|json)$/i, '');
    let entries, save;
    if (/\.json$/i.test(filename)) {
      const read = await readTavernFile(file);
      if (!read.items.length) throw new Error(read.skipped[0]?.why || '文件里没有 JSON 数据');
      const { json } = read.items[0];
      if (json?.app === 'moyu' && Array.isArray(json.stories)) throw new Error('这是墨游备份，请前往「备份 → 导入备份」');
      if (detectKind(json) !== 'unknown') {
        if (await importTavernResult(read)) await onImported();
        return;
      }
      entries = ruleJsonEntries(json, stem);
      save = () => importRuleJsonPack(json, filename, entries);
    } else if (/\.(md|markdown|txt)$/i.test(filename)) {
      const source = await file.text();
      entries = modulesFromMarkdown(source, stem);
      save = () => importMarkdownPack(source, filename);
    } else {
      throw new Error('请选择 Word（.docx）、Markdown、TXT 或 JSON 文件');
    }
    if (!entries.length) throw new Error('文件里没有内容');
    const preview = entries.slice(0, 20).map(entry => '· ' + entry.name).join('\n');
    if (!confirm(`将导入 ${entries.length} 个模块：\n${preview}${entries.length > 20 ? '\n……' : ''}\n\n都按“一直发送”导入，之后可以逐个改。继续？`)) return;
    const { mods } = await save();
    toast(`已导入 ${mods.length} 个模块`);
    await onImported();
  } catch (error) {
    toast('导入失败：' + error.message, 4200);
  }
}

function sw(checked, onchange) {
  const input = el('input', { type: 'checkbox', onchange: () => onchange(input.checked) });
  input.checked = !!checked;
  return el('label', { class: 'switch' }, input, el('span'));
}

function seg(options, value, onpick) {
  const box = el('div', { class: 'seg' });
  for (const [v, label] of options) {
    const b = el('button', { class: v === value ? 'on' : '', onclick: () => { box.querySelectorAll('button').forEach((x) => x.classList.remove('on')); b.classList.add('on'); onpick(v); } }, label);
    box.append(b);
  }
  return box;
}

function readingSlider(dimension, value, preview, save) {
  const { label, property, min, max, step, unit } = dimension;
  const input = el('input', { type: 'range', min, max, step, value, 'aria-label': label });
  const readout = el('output', { text: value + unit });
  const minus = el('button', { type: 'button', class: 'btn small', 'aria-label': '减小' + label }, '−');
  const plus = el('button', { type: 'button', class: 'btn small', 'aria-label': '增大' + label }, '＋');
  const update = () => {
    const next = input.valueAsNumber;
    readout.textContent = next + unit;
    minus.disabled = next <= min;
    plus.disabled = next >= max;
    preview.style.setProperty(property, next + unit);
  };
  const commit = () => {
    update();
    void save(input.valueAsNumber).catch(error => toast(error.message, 4000));
  };
  minus.addEventListener('click', () => { input.stepDown(); commit(); });
  plus.addEventListener('click', () => { input.stepUp(); commit(); });
  input.addEventListener('input', update);
  input.addEventListener('change', commit);
  update();
  return el('div', { class: 'reading-slider' }, el('span', {}, label), minus, input, plus, readout);
}

/** 可搜索的模型选择框，返回选中的模型名（取消返回 null） */
function pickModel(list, current = '') {
  return new Promise((resolve) => {
    let picked = null;
    const s = sheet({ title: `选择模型（共 ${list.length} 个）`, onClose: () => resolve(picked) });
    const q = el('input', { type: 'text', placeholder: '搜索，例如 claude、gemini、deepseek', autocapitalize: 'off', autocorrect: 'off', spellcheck: 'false' });
    const box = el('div', { class: 'menu-list' });
    const draw = () => {
      const k = q.value.trim().toLowerCase();
      const hits = list.filter((m) => !k || m.toLowerCase().includes(k));
      box.replaceChildren(...hits.slice(0, 400).map((m) => el('button', {
        style: { wordBreak: 'break-all' },
        onclick: () => { picked = m; s.close(); },
      }, m + (m === current ? '  ✓' : ''))));
      if (!hits.length) box.append(el('div', { class: 'hint', text: '没有匹配的模型' }));
    };
    q.addEventListener('input', draw);
    s.body.append(el('div', { class: 'field', style: { marginBottom: '6px' } }, q), box);
    s.foot.remove();
    draw();
  });
}

export async function render(root, { section }) {
  const wrap = el('div', { class: 'wrap' });
  const appearanceLinks = el('div', { class: 'document-toolbar', hidden: true },
    ...[['外观', '阅读'], ['连接', 'API 连接'], ['服务器转发', '服务器转发（可选）'], ['备份', '备份']].map(([label, section]) =>
      el('button', { class: 'btn small', onclick: () => {
        const heading = [...wrap.querySelectorAll('.settings-section > summary')].find(summary => summary.dataset.section === section);
        if (!heading) return;
        heading.parentElement.open = true;
        heading.focus({ preventScroll: true });
        heading.scrollIntoView({ block: 'start' });
      } }, label)));
  root.append(el('div', { class: 'view' },
    el('div', { class: 'topbar' },
      el('div', { class: 'title', style: { paddingLeft: '6px', minHeight: '36px', display: 'flex', alignItems: 'center' } }, el('span', { class: 'document-original-label', text: '设置' }),
        el('span', { class: 'document-theme-label', hidden: true, text: '偏好设置' }))
    ),
    appearanceLinks, el('div', { class: 'scroll' }, wrap)
  ));

  let backupView;
  async function draw() {
    backupView?.abort();
    const backup = backupView = new AbortController();
    wrap.replaceChildren();
    const conns = await getConnections();
    const defId = await getDefaultConnId();

    // ── 连接 ──
    wrap.append(el('div', { class: 'section-title', id: 'sec-connections', 'data-fold-key': 'API 连接', text: 'API 连接' }));
    const memoryId = await getMemoryConnId();
    let usableMemoryId = conns.some(c => c.id === memoryId && canUseMemoryConnection(c)) ? memoryId : '';
    const memoryPicker = el('select', { 'aria-label': '记忆整理 API' },
      el('option', { value: '' }, memoryId && !usableMemoryId ? '原连接不可用，请重新选择' : '未配置'),
      ...conns.map(c => el('option', { value: c.id, disabled: !canUseMemoryConnection(c) }, `${connLabel(c)}（${c.model || '未填模型'}）`)));
    memoryPicker.value = usableMemoryId;
    memoryPicker.addEventListener('change', async () => {
      memoryPicker.disabled = true;
      try {
        await setMemoryConnId(memoryPicker.value || null);
        usableMemoryId = memoryPicker.value;
        memoryPicker.options[0].textContent = '未配置';
        toast(memoryPicker.value ? '已设置全局记忆整理 API' : '已清除记忆整理 API');
      } catch {
        memoryPicker.value = usableMemoryId;
        toast('记忆整理 API 保存失败');
      } finally { memoryPicker.disabled = false; }
    });
    wrap.append(el('div', { class: 'card' },
      el('div', { class: 'field', style: { marginBottom: 0 } },
        el('label', { text: '记忆整理 API' }), memoryPicker,
        el('div', { class: 'hint', text: '所有故事的前情档案和主角卡更新共用。未配置时暂停整理。' }))));

    if (!conns.length) wrap.append(el('div', { class: 'card hint', style: { marginTop: 0 }, text: '还没有连接。点下面添加：需要接口地址、密钥和模型名。' }));
    for (const c of conns) {
      const isDef = c.id === defId || (!defId && c === conns[0]);
      let url = '';
      try { url = c.format === 'vertex' ? `地区 ${c.region || 'global'}` : normalizeUrl(guessFormat(c), c.baseUrl); } catch {}
      wrap.append(el('div', { class: 'card' },
        el('div', { style: { fontWeight: '600' } }, connLabel(c), isDef ? el('span', { class: 'badge', text: '默认' }) : null),
        el('div', { class: 'hint', style: { marginTop: '4px', wordBreak: 'break-all' } },
          `${FORMAT_LABEL[c.format || 'auto']} · ${c.model || '未填模型'}` + (priceLabel(c) ? ` · ${priceLabel(c)}` : ''), el('br'), url),
        el('div', { class: 'row', style: { marginTop: '10px' } },
          el('button', { class: 'btn small', onclick: () => editConn(c) }, '编辑 / 测试'),
          el('button', { class: 'btn small ghost', onclick: () => editConn(c, { duplicate: true }) }, '复制连接'),
          isDef ? null : el('button', { class: 'btn small ghost', onclick: async () => { await setDefaultConnId(c.id); toast('已设为默认'); draw(); } }, '设为默认')
        )
      ));
    }
    wrap.append(el('button', { class: 'btn block', onclick: () => editConn(null) }, '＋ 添加连接'));

    // 转发凭证仅在本机 kv；exportAll 使用白名单，不导出 relay 配置。
    const relay = await getRelay();
    const relayAddress = el('input', { type: 'url', placeholder: 'https://你的服务器地址', autocapitalize: 'off', autocorrect: 'off', spellcheck: 'false' });
    relayAddress.value = relay.url || '';
    const relayToken = el('input', { type: 'password', autocomplete: 'off', placeholder: '服务器口令', autocapitalize: 'off', autocorrect: 'off', spellcheck: 'false' });
    relayToken.value = relay.token || '';
    const relayOn = el('input', { type: 'checkbox' }); relayOn.checked = !!relay.on;
    const relayRegion = el('select');
    for (const [v, label] of [['', '不确定'], ['mainland', '中国大陆'], ['overseas', '中国香港 / 海外']]) relayRegion.append(el('option', { value: v }, label));
    relayRegion.value = relay.region || '';
    const readRelay = () => ({ url: relayAddress.value, token: relayToken.value, on: relayOn.checked, region: relayRegion.value });
    const relayResult = el('div', { class: 'hint' });
    const relayTest = el('button', { class: 'btn', onclick: async () => {
      relayTest.disabled = true; relayResult.textContent = '测试中…';
      try { await testRelay(readRelay()); relayResult.textContent = '✓ HTTPS 和口令都能用。保存后，在需要的连接里打开“经服务器转发”。'; }
      catch (e) { relayResult.textContent = e.message; }
      finally { relayTest.disabled = false; }
    } }, '测试');
    wrap.append(el('div', { class: 'section-title', text: '服务器转发（可选）' }),
      el('div', { class: 'card' },
        el('div', { class: 'field' }, el('label', { text: 'HTTPS 地址' }), relayAddress),
        el('div', { class: 'field' }, el('label', { text: '转发口令' }), relayToken),
        el('div', { class: 'field' }, el('label', { text: '服务器地区' }), relayRegion),
        el('div', { class: 'switch-row' }, el('div', { class: 'lbl' }, '启用服务器转发'), el('label', { class: 'switch' }, relayOn, el('span'))),
        el('div', { class: 'hint', text: '切走或关掉网页后，正文和番外仍可在服务器生成。成功后最多保留 24 小时。普通备份不带口令。大陆服务器建议只转发国内可访问的中转站。' }),
        el('div', { class: 'row' }, relayTest, el('button', { class: 'btn primary', onclick: async () => {
          try { await saveRelay(readRelay()); relayResult.textContent = '已保存。每个连接可以单独开关转发。'; toast('转发设置已保存'); }
          catch (e) { relayResult.textContent = e.message; }
        } }, '保存转发设置')),
        relayResult));

    // ── 默认规则 ──
    wrap.append(el('div', { class: 'section-title', text: '新故事的默认规则' }));
    const rules = el('textarea', { class: 'tall' });
    rules.value = await getDefaultRules();
    wrap.append(el('div', { class: 'card' },
      el('div', { class: 'field', style: { marginBottom: '8px' } }, rules),
      el('div', { class: 'hint', style: { marginTop: 0, marginBottom: '10px' } }, '新建故事时会复制一份；已有的故事不受影响（在故事设定里单独改）。'),
      el('div', { class: 'row' },
        el('button', { class: 'btn small primary', onclick: async () => { await db.kvSet('defaultRules', rules.value); toast('默认规则已保存'); } }, '保存'),
        el('button', { class: 'btn small ghost', onclick: () => { if (confirm('恢复成内置的通用规则？')) rules.value = DEFAULT_RULES; } }, '恢复内置'),
        el('span', { class: 'spacer' }),
        el('button', { class: 'btn small ghost', onclick: async () => { await saveFile('墨游_默认规则.txt', rules.value, 'text/plain'); } }, '导出文本'),
        el('button', { class: 'btn small ghost', onclick: async () => { const f = await pickFile('.txt,.md,text/plain'); if (f) { rules.value = f.text; toast('已读入，记得点保存'); } } }, '导入文本')
      )
    ));

    // ── 规则模块 ──
    const allMods = await getModules();
    const mods = allMods.filter((m) => !m.pack);
    const packs = (await getPacks()).filter((p) => allMods.some((m) => m.pack === p.id));
    const modTitle = el('div', { class: 'section-title', id: 'sec-modules', text: '规则模块（所有故事共用，每个故事自己选启用哪些）' });
    wrap.append(modTitle);
    const modCard = el('div', { class: 'card' });
    if (!mods.length && !packs.length) modCard.append(el('div', { class: 'hint', style: { marginTop: 0, marginBottom: '10px' } }, '模块是可以在多个故事之间复用的规则块，比如“文风”和“弹幕写法”。支持导入 Word、Markdown、TXT 和 JSON。'));
    modCard.append(rulePanel({ mods: allMods, packs, onEdit: editModule,
      onGroup: async (ids) => {
        const name = await promptText({ title: '归为同一份预设', placeholder: '填写预设名称', multiline: false });
        if (!name?.trim()) return;
        await groupModules(ids, name); await draw(); toast('已归组');
      },
      onDelete: async (ids) => {
        const stories = await db.all('stories');
        const affected = stories.filter(st => ids.some(id => st.modules?.[id]));
        if (!confirm(`删除所选 ${ids.length} 条规则？有 ${affected.length} 个故事启用了其中的模块。删除后可撤销。`)) return;
        await deleteModules(ids); await draw(); toast('已删除，可点“撤销上次删除”恢复');
      },
      onUndo: async () => { const n = await undoModuleDelete(); await draw(); toast(n ? `已恢复 ${n} 条规则` : '没有可以撤销的删除'); },
    }));
    modCard.append(el('div', { class: 'row', style: { marginTop: '10px' } },
      el('button', { class: 'btn small primary', onclick: () => editModule(null) }, '＋ 新模块'),
      el('button', { class: 'btn small', onclick: async () => { if (await importFlow(null)) draw(); } }, '导入酒馆文件'),
      el('button', { class: 'btn small', onclick: () => importRuleFile(draw) }, '导入文件'),
      (await db.kvGet(WORD_IMPORT_UNDO, null)) ? el('button', { class: 'btn small ghost', onclick: async () => {
        if (await undoWordImport()) { await draw(); toast('已撤销上次 Word 导入'); }
      } }, '撤销上次 Word 导入') : null,
      mods.length ? el('button', { class: 'btn small ghost', onclick: async () => { await saveFile('墨游_规则模块.md', modulesToMarkdown(await getModules()), 'text/markdown'); } }, '导出') : null));
    wrap.append(modCard);

    // ── 番外 ──
    const tpls = await getTemplates();
    wrap.append(el('div', { class: 'section-title', id: 'sec-fanwai', text: '番外模板与通用要求' }));
    const fwCard = el('div', { class: 'card' });
    for (const t of tpls) {
      fwCard.append(el('div', { class: 'switch-row', style: { cursor: 'pointer' }, onclick: () => editTemplate(t) },
        el('div', { class: 'lbl' }, t.name, el('small', { text: `默认知情：${(SCOPES[t.scope] || '').split('：')[0]} · ${t.text.length} 字` })),
        el('span', { class: 'muted', text: '›' })));
    }
    fwCard.append(el('div', { class: 'row', style: { marginTop: '10px' } },
      el('button', { class: 'btn small primary', onclick: () => editTemplate(null) }, '＋ 新模板'),
      el('button', { class: 'btn small', onclick: () => editBase() }, '番外通用要求'),
      el('button', {
        class: 'btn small',
        onclick: async () => {
          const f = await pickFile('.md,.txt,text/plain,text/markdown');
          if (!f) return;
          const found = modulesFromMarkdown(f.text, f.name.replace(/\.(md|txt)$/i, ''));
          if (!found.length) { toast('文件里没有内容'); return; }
          if (!confirm(`拆出 ${found.length} 个番外模板：\n${found.map((x) => '· ' + x.name).slice(0, 20).join('\n')}\n\n导入后可以逐个改知情范围。继续？`)) return;
          const list = await getTemplates();
          for (const x of found) list.push({ ...newTemplate(), name: x.name, text: x.text });
          await saveTemplates(list); toast(`已导入 ${found.length} 个模板`); draw();
        },
      }, '导入 markdown'),
      el('button', { class: 'btn small ghost', onclick: async () => { await saveFile('墨游_番外模板.md', modulesToMarkdown(await getTemplates()), 'text/markdown'); } }, '导出')));
    wrap.append(fwCard);

    // ── 阅读 ──
    const p = getPrefs();
    const readingAppearance = el('div');
    let readingFonts = await listReadingFonts();
    const importCaption = el('span', { text: '导入字体…' });
    // 直接让用户点击文件控件。iOS 原生下拉菜单关闭后可能不再允许脚本打开另一个选择器。
    // 扩展名和字体内容在选完后校验，避免“文件”按系统类型过滤掉可用字体。
    const fontFile = el('input', { type: 'file', 'aria-label': '导入字体', onchange: async () => {
      const file = fontFile.files?.[0];
      fontFile.value = '';
      if (!file || fontFile.disabled) return;
      const { fontKey } = readingTheme(getPrefs().theme);
      fontFile.disabled = true;
      importCaption.textContent = '正在导入…';
      try {
        const font = await importReadingFont(file);
        readingFonts = await listReadingFonts();
        await setPrefs({ [fontKey]: font.id });
        drawReadingAppearance();
        toast('已导入字体「' + font.name + '」');
      } catch (error) { toast('导入失败：' + error.message, 4000); }
      finally {
        fontFile.disabled = false;
        importCaption.textContent = '导入字体…';
      }
    } });
    const importFont = el('label', { class: 'btn small reading-font-import', title: '支持 TTF、OTF 和 WOFF2' }, importCaption, fontFile);
    function drawReadingAppearance() {
      const current = getPrefs();
      const theme = readingTheme(current.theme);
      const { fontKey, colorKey, sizeKey } = theme;
      const fontPicker = el('select', {
        class: 'reading-select', 'aria-label': '正文字体',
        onchange: () => {
          setPrefs({ [fontKey]: fontPicker.value });
          drawReadingAppearance();
        },
      },
        el('option', { value: 'serif' }, '宋体'),
        el('option', { value: 'sans' }, '黑体'),
        el('option', { value: 'kinghwa' }, '京华老宋体'),
        ...readingFonts.map(font => el('option', { value: font.id }, font.name)));
      const localFont = readingFonts.find(font => font.id === current[fontKey]);
      fontPicker.value = [...fontPicker.options].some(option => option.value === current[fontKey])
        ? current[fontKey] : DEFAULT_PREFS[fontKey];
      const preview = el('div', { class: 'reading-preview' },
        el('p', {}, '窗外的雨渐渐停了。树叶上还挂着水珠，街角的灯亮了起来。'),
        el('p', { class: 'dialogue-text' }, '“再坐一会儿吧。”'));
      const design = el('details', { class: 'reading-design' }, el('summary', {}, '字体设计'), preview);
      design.open = readingAppearance.querySelector('.reading-design')?.open ?? false;
      for (const dimension of READING_DIMENSIONS) {
        design.append(readingSlider(dimension, readingDimension(theme, dimension, current), preview, value => {
          if (dimension.key === 'size') return setPrefs({ [sizeKey]: value });
          const spacing = getPrefs().readingSpacing;
          return setPrefs({ readingSpacing: {
            ...spacing, [theme.id]: { ...spacing?.[theme.id], [dimension.key]: value },
          } });
        }));
      }
      design.append(el('div', { class: 'switch-row' }, el('div', { class: 'lbl' }, '正文字体'), fontPicker),
        el('div', { class: 'row end' }, importFont, localFont ? el('button', { class: 'btn small ghost', onclick: async () => {
          if (!confirm('删除本机字体「' + localFont.name + '」？')) return;
          try {
            await deleteReadingFont(localFont.id);
            const updated = getPrefs();
            const patch = {};
            for (const { fontKey } of READING_THEMES) {
              if (updated[fontKey] === localFont.id) patch[fontKey] = DEFAULT_PREFS[fontKey];
            }
            await setPrefs(patch);
            readingFonts = await listReadingFonts();
            drawReadingAppearance();
          } catch (error) { toast(error.message, 4000); }
        } }, '删除此字体') : null));
      const colorPanel = el('div', { class: 'reading-colors' });
      const defaultColors = window.getComputedStyle(document.documentElement);
      for (const [key, label, token, property] of [
        ['narration', '旁白', '--text', '--custom-narration'],
        ['dialogue', '台词', '--dialogue', '--custom-dialogue'],
      ]) {
        const saved = current[colorKey]?.[key];
        const original = defaultColors.getPropertyValue(token).trim();
        const value = isReadingColor(saved) ? saved : isReadingColor(original) ? original : '#292823';
        const sample = el('input', { type: 'color', value, 'aria-label': label + '颜色' });
        const hex = el('input', { type: 'text', value, 'aria-label': label + '色值', maxlength: 7, spellcheck: 'false' });
        const commit = (next) => {
          if (!isReadingColor(next)) {
            hex.value = sample.value;
            toast('请输入形如 #2C4353 的六位色值');
            return;
          }
          sample.value = hex.value = next.toLowerCase();
          preview.style.removeProperty(property);
          setPrefs({ [colorKey]: { ...getPrefs()[colorKey], [key]: next } });
        };
        sample.addEventListener('input', () => {
          hex.value = sample.value;
          preview.style.setProperty(property, sample.value);
        });
        sample.addEventListener('change', () => commit(sample.value));
        hex.addEventListener('change', () => commit(hex.value.trim()));
        hex.addEventListener('keydown', event => { if (event.key === 'Enter') hex.blur(); });
        colorPanel.append(el('div', { class: 'switch-row' }, el('div', { class: 'lbl' }, label),
          el('div', { class: 'reading-color-inputs' }, sample, hex)));
      }
      colorPanel.append(el('button', { class: 'btn small', onclick: () => {
        setPrefs({ [colorKey]: null });
        drawReadingAppearance();
      } }, '恢复主题配色'));
      design.append(colorPanel);
      readingAppearance.replaceChildren(design);
    }
    drawReadingAppearance();
    const themePicker = el('select', { class: 'reading-select', 'aria-label': '阅读主题', onchange: () => {
      setPrefs({ theme: themePicker.value });
      drawReadingAppearance();
    } }, READING_THEMES.map(({ id, label }) => el('option', { value: id }, label)));
    themePicker.value = readingTheme(p.theme).id;
    wrap.append(el('div', { class: 'section-title', text: '阅读' }));
    wrap.append(el('div', { class: 'card' },
      el('div', { class: 'switch-row' }, el('div', { class: 'lbl' }, '阅读主题'), themePicker),
      readingAppearance,
      el('div', { class: 'switch-row' }, el('div', { class: 'lbl' }, '段首缩进'), sw(p.indent, (v) => setPrefs({ indent: v }))),
      el('div', { class: 'switch-row' }, el('div', { class: 'lbl' }, '关键词加粗与强调色'), sw(p.emphasis !== false, (v) => setPrefs({ emphasis: v }))),
      el('div', { class: 'switch-row' }, el('div', { class: 'lbl' }, '台词柔和配色'), sw(p.dialogueColor !== false, (v) => setPrefs({ dialogueColor: v }))),
      el('div', { class: 'switch-row' }, el('div', { class: 'lbl' }, '弹幕默认展开'), sw(p.danmuOpen, (v) => setPrefs({ danmuOpen: v })))
    ));

    // ── 花费 ──
    const month = await getMonthSpend();
    const budget = await getBudget();
    const bAmt = el('input', { type: 'number', min: '0', step: '1', placeholder: '不提醒', style: { flex: 1 } }); bAmt.value = budget.amount ?? '';
    const bCur = el('select', { style: { width: '110px', flex: 'none' } }); bCur.append(el('option', { value: 'CNY' }, '¥'), el('option', { value: 'USD' }, '$')); bCur.value = budget.currency || 'CNY';
    const spent = ['CNY', 'USD'].filter((k) => month[k] > 0).map((k) => CUR[k] + (month[k] < 0.01 ? Number(month[k].toPrecision(2)) : month[k].toFixed(2))).join(' + ') || (month.count ? '算不出金额（连接没设计价方式）' : '—');
    wrap.append(el('div', { class: 'section-title', text: '花费' }));
    wrap.append(el('div', { class: 'card' },
      el('div', { style: { fontWeight: '600' } }, `本月 ${spent}`),
      el('div', { class: 'hint', style: { marginTop: '2px' } }, `共 ${month.count} 次调用 · 输入 ${fmtTokens(month.input)} · 输出 ${fmtTokens(month.output)} token。金额按各连接设的价格估算（按次或按 token）；每一笔明细在游玩页“⋯ → 花费”。`),
      el('div', { class: 'field', style: { marginTop: '12px', marginBottom: '8px' } }, el('label', { text: '每月提醒线（超过后每天提醒一次）' }),
        el('div', { class: 'row', style: { flexWrap: 'nowrap' } }, bAmt, bCur)),
      el('button', { class: 'btn small primary', onclick: async () => { await setBudget({ amount: bAmt.value === '' ? '' : Number(bAmt.value), currency: bCur.value }); toast('提醒线已保存'); } }, '保存提醒线')
    ));

    // ── 备份 ──
    const info = await storageInfo();
    const used = info.usage != null ? `已用 ${(info.usage / 1048576).toFixed(1)} MB` : '';
    wrap.append(el('div', { class: 'section-title', text: '备份' }), cloudBackupControls(backup.signal));
    wrap.append(el('div', { class: 'card' },
      el('div', { class: 'row' },
        el('button', {
          class: 'btn small primary',
          onclick: async () => {
            const data = await exportAll();
            const d = new Date();
            await saveFile(`墨游_全部备份_${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}.json`, JSON.stringify(data));
          },
        }, '导出全部'),
        el('button', {
          class: 'btn small',
          onclick: async () => {
            // iOS 会将自定义的 .moyu 文件排除在 JSON 类型选择器之外。
            const file = await pickRawFile(null);
            if (!file) return;
            try {
              if (await isMigrationFile(file)) { openMigrationDialog(file); return; }
              const data = JSON.parse(await file.text());
              if (!confirm('导入后，同一个故事会被备份里的版本覆盖。继续？')) return;
              const r = await importData(data);
              toast(`已导入 ${r.stories} 个故事${r.connections ? `、${r.connections} 个连接（需要重新填密钥）` : ''}`);
              draw();
            } catch (e) { toast('导入失败：' + e.message, 4000); }
          },
        }, '导入备份')
      ),
      el('div', { class: 'hint' },
        '普通备份不含 API 密钥。',
        el('br'), [used, info.persisted === true ? '已开启持久存储' : info.persisted === false ? '系统未允许持久存储，记得常备份' : ''].filter(Boolean).join(' · ')),
      migrationControls()
    ));

    // ── 关于 ──
    const pwaStatus = el('div', { class: 'hint', role: 'status' }, 'Service Worker：正在检测…');
    let pwaCheck = 0;
    async function refreshPwaStatus() {
      const check = ++pwaCheck;
      try {
        const { version, controller, active, waiting, installing, lastStage } = await readPwaStatus();
        if (check !== pwaCheck || backup.signal.aborted) return;
        const phases = [active && '活动 ' + active, waiting && '等待 ' + waiting, installing && '安装 ' + installing].filter(Boolean);
        pwaStatus.replaceChildren(
          'Service Worker：' + (version ?? (controller ? '未报告版本' : '尚未接管页面')),
          version && version !== APP_VERSION ? el('div', {}, '当前页面仍在使用旧缓存版本') : '',
          phases.length ? el('div', {}, phases.join(' · ')) : '',
          lastStage?.endsWith('-failed') ? el('div', {}, '上次离线更新失败') : ''
        );
      } catch {
        if (check === pwaCheck && !backup.signal.aborted) pwaStatus.textContent = 'Service Worker：无法读取状态';
      }
    }
    wrap.append(el('div', { class: 'section-title', text: '关于' }));
    wrap.append(el('div', { class: 'card hint', style: { marginTop: 0 } },
      `页面版本：${APP_VERSION}`, pwaStatus,
      '存档默认在本机浏览器保存。开启云端同步后，跑团存档和日常聊天记录会备份到你设置的服务器。',
      el('br'),
      'iPhone 上，Safari 里打开和主屏图标打开是两份不同的数据。加到主屏后，请一直从图标进入。',
      el('div', { class: 'row', style: { marginTop: '10px' } },
        el('button', { class: 'btn small', onclick: () => window.dispatchEvent(new Event('moyu:refresh')) }, '检查更新并刷新'))
    ));
    collapseSettings(wrap, section);
    const about = pwaStatus.closest('details');
    about?.addEventListener('toggle', () => { if (about.open) void refreshPwaStatus(); });
    navigator.serviceWorker?.addEventListener('controllerchange', refreshPwaStatus, { signal: backup.signal });
    void refreshPwaStatus();
  }

  // ───── 连接编辑 ─────
  async function editConn(existing, { duplicate = false } = {}) {
    const conns = await getConnections();
    const relayConfig = await getRelay();
    const isNew = !existing || duplicate;
    const c = existing ? { ...existing } : {
      id: uid(), name: '', format: 'auto', baseUrl: '', apiKey: '', model: '', maxTokens: 8000, mt8000: true, temperature: '', stream: true, createdAt: Date.now(),
    };
    if (duplicate) Object.assign(c, { id: uid(), name: '', createdAt: Date.now() });
    let flexCheck;
    const s = sheet({ title: duplicate ? '复制连接' : isNew ? '添加连接' : '编辑连接',
      onClose: () => flexCheck?.abort() });

    const name = el('input', { type: 'text', placeholder: duplicate ? '留空则显示模型名' : '随便起个名字，例：我的中转' }); name.value = c.name || '';
    const fmt = el('select');
    for (const [k, v] of Object.entries(FORMAT_LABEL)) fmt.append(el('option', { value: k }, v));
    fmt.value = c.format || 'auto';
    const base = el('input', { type: 'text', placeholder: 'https://你的中转站域名/v1', autocapitalize: 'off', autocorrect: 'off', spellcheck: 'false' });
    base.value = c.baseUrl || '';
    const urlHint = el('div', { class: 'hint', style: { wordBreak: 'break-all' } });
    const key = el('input', { type: 'password', placeholder: 'sk-…', autocapitalize: 'off', autocorrect: 'off', spellcheck: 'false', autocomplete: 'off' });
    key.value = c.format === 'vertex' ? '' : (c.apiKey || '');
    key.style.flex = '1';
    const showKey = el('button', { class: 'btn small ghost', style: { whiteSpace: 'nowrap', flex: 'none' }, onclick: () => { key.type = key.type === 'password' ? 'text' : 'password'; showKey.textContent = key.type === 'password' ? '显示' : '隐藏'; } }, '显示');
    const dl = el('datalist', { id: 'models-' + c.id });
    const model = el('input', { type: 'text', placeholder: '例：claude-sonnet-4-6、deepseek-chat', list: dl.id, autocapitalize: 'off', autocorrect: 'off', spellcheck: 'false' });
    model.value = c.model || '';
    const maxT = el('input', { type: 'number', min: '256', step: '256' }); maxT.value = c.maxTokens ?? 8000;
    const contextLimit = el('input', { type: 'number', min: '1', step: '1', placeholder: '未知可留空', 'aria-label': '日常聊天上下文硬上限' });
    contextLimit.value = c.contextLimitTokens ?? '';
    model.addEventListener('input', () => { if (model.value.trim() !== c.model) contextLimit.value = ''; });
    const temp = el('input', { type: 'number', min: '0', max: '2', step: '0.05', placeholder: '留空' }); temp.value = c.temperature ?? '';
    const streamSw = el('input', { type: 'checkbox' }); streamSw.checked = c.stream !== false;
    const viaRelay = el('input', { type: 'checkbox' }); viaRelay.checked = !!c.viaRelay;
    const promptCache = el('input', { type: 'checkbox', 'aria-label': '正文提示缓存' }); promptCache.checked = c.promptCache === true;
    const visionInput = el('input', { type: 'checkbox', 'aria-label': '日常聊天图片输入' });
    visionInput.checked = c.visionInput === true;
    for (const field of [fmt, base, model]) field.addEventListener('input', () => { visionInput.checked = false; });
    const priceIn = el('input', { type: 'number', min: '0', step: '0.01', placeholder: '不填' }); priceIn.value = c.priceIn ?? '';
    const priceOut = el('input', { type: 'number', min: '0', step: '0.01', placeholder: '不填' }); priceOut.value = c.priceOut ?? '';
    const priceCache = el('input', { type: 'number', min: '0', step: '0.01', placeholder: '同输入价' }); priceCache.value = c.priceCache ?? '';
    const priceCacheWrite = el('input', { type: 'number', min: '0', step: 'any', placeholder: '同输入价' }); priceCacheWrite.value = c.priceCacheWrite ?? '';
    const priceCacheStorage = el('input', { type: 'number', min: '0', step: 'any', placeholder: '不填写则不估算' }); priceCacheStorage.value = c.priceCacheStorage ?? '';
    const cachePriceField = el('div', { class: 'field' });
    const currency = el('select'); currency.append(el('option', { value: 'CNY' }, '人民币 ¥'), el('option', { value: 'USD' }, '美元 $')); currency.value = c.currency || 'CNY';
    const perCall = el('input', { type: 'number', min: '0', step: '0.001', placeholder: '例：0.05' }); perCall.value = c.pricePerCall ?? '';
    // 计价方式：按次 / 按 token / 不算钱（以前填过 token 单价的默认按 token）
    let pMode = c.priceMode || ((c.priceIn !== '' && c.priceIn != null) || (c.priceOut !== '' && c.priceOut != null) ? 'token' : 'none');
    const tokenBox = el('div');
    const callBox = el('div');
    const modeHint = el('div', { class: 'hint' });
    const pModeSeg = seg([['call', '按次'], ['token', '按 token'], ['none', '不算钱']], pMode, (v) => { pMode = v; showMode(); });
    const showMode = () => {
      tokenBox.style.display = pMode === 'token' ? '' : 'none';
      callBox.style.display = pMode === 'call' ? '' : 'none';
      modeHint.textContent = pMode === 'call' ? '每次请求（正文、续写、整理前情、补选项、番外……各算一次）按这个价格记。token 照样统计。'
        : pMode === 'token' ? '单位都是“每百万 token”，照中转站或官方的价格表填。'
        : '只统计 token 和次数，不算钱。';
    };
    const log = el('div', { class: 'test-log' });

    // Google Vertex AI：不用地址和 sk- 密钥，改成粘贴服务账号 JSON + 地区
    const isV = () => fmt.value === 'vertex';
    const saText = el('textarea', { class: 'tall', placeholder: '把服务账号的 .json 文件内容整段粘贴进来（包括最外层的 { 和 }）', autocapitalize: 'off', autocorrect: 'off', spellcheck: 'false', style: { fontFamily: 'ui-monospace, monospace', fontSize: '12px' } });
    if (c.format === 'vertex') saText.value = c.apiKey || '';
    const saStatus = el('div', { class: 'hint' });
    const checkSa = () => {
      if (!saText.value.trim()) { saStatus.textContent = '只存在这台设备上，普通备份不会带出去。这份 JSON 权限比普通密钥大，建议在 Google Cloud 里只给这个服务账号开 Vertex AI User 权限。'; return; }
      try { const j = parseServiceAccount(saText.value); saStatus.textContent = `✓ 看起来没问题：项目 ${j.project_id} · ${j.client_email}`; }
      catch (e) { saStatus.textContent = '✗ ' + e.message + (e.hint ? '：' + e.hint : ''); }
    };
    saText.addEventListener('input', checkSa);
    // 默认打码，免得截图时把私钥带出去
    saText.style.webkitTextSecurity = 'disc';
    const saShow = el('button', { class: 'btn small ghost', onclick: () => { const hid = saText.style.webkitTextSecurity === 'disc'; saText.style.webkitTextSecurity = hid ? 'none' : 'disc'; saShow.textContent = hid ? '隐藏' : '显示'; } }, '显示');
    const saFile = el('button', { class: 'btn small', onclick: async () => { const f = await pickFile('.json,application/json'); if (f) { saText.value = f.text; checkSa(); refreshUrl(); } } }, '从文件导入');
    const region = el('input', { type: 'text', placeholder: 'global', autocapitalize: 'off', autocorrect: 'off', spellcheck: 'false' }); region.value = c.region || 'global';
    const baseField = el('div', { class: 'field' });
    const keyField = el('div', { class: 'field' });
    const saField = el('div', { class: 'field' }, el('label', { text: '服务账号 JSON' }), saText, el('div', { class: 'row', style: { marginTop: '6px' } }, saFile, saShow), saStatus);
    const regionField = el('div', { class: 'field' }, el('label', { text: '地区' }), region, el('div', { class: 'hint', text: '一般填 global。' }));
    const vertexUrl = el('div', { class: 'hint', style: { wordBreak: 'break-all' } });
    regionField.append(vertexUrl);
    const backupFields = el('div', { class: 'field' },
      el('label', { text: '同模型备用连接' }),
      el('div', { class: 'hint', text: '主连接为 A。正文和番外经新版转发时，遇到临时 429 或 5xx 会按顺序轮换，最多重试 25 分钟。直连跳过冷却中的连接，含主连接最多尝试 3 次。经转发时会一并发送候选连接的临时令牌。后台长效重试使用隐式缓存。' }));
    const backups = ['① B', '② C', '③ D'].map(label => {
      const select = el('select', { 'aria-label': '备用 ' + label });
      backupFields.append(el('div', { class: 'field' }, el('label', { text: '备用 ' + label }), select));
      return select;
    });
    const fillBackups = (ids) => {
      const choices = conns.filter(other => sameVertexModel({ id: c.id, model: model.value }, other));
      backups.forEach((select, i) => {
        select.replaceChildren(el('option', { value: '' }, '未选择'),
          ...choices.map(other => el('option', { value: other.id }, connLabel(other) + ' · ' + (other.region || 'global'))));
        select.value = ids[i] || '';
      });
    };
    fillBackups(c.vertexBackups || []);
    const selectedIds = () => backups.map(select => select.value);
    model.addEventListener('input', () => fillBackups(selectedIds()));
    const showFmt = () => {
      const v = isV();
      cachePriceField.replaceChildren(el('label', { text: v ? '缓存存储价（每百万 token 每小时）' : '缓存写入价（每百万 token）' }), v ? priceCacheStorage : priceCacheWrite);
      cachePriceField.hidden = !v && fmt.value !== 'anthropic';
      baseField.style.display = keyField.style.display = v ? 'none' : '';
      backupFields.style.display = saField.style.display = regionField.style.display = v ? '' : 'none';
      model.placeholder = v ? '例：gemini-3.8-flash' : '例：claude-sonnet-4-6、deepseek-chat';
      relayWarning.textContent = v && relayConfig.region === 'mainland' ? '大陆服务器连不上 Google，建议直连。' : '先在设置中保存转发服务器。关掉此开关即可恢复直连。';
      if (v) checkSa();
    };

    const read = () => ({
      ...c, name: name.value.trim(), format: fmt.value, baseUrl: isV() ? '' : base.value.trim(), apiKey: isV() ? saText.value.trim() : key.value.trim(),
      region: region.value.trim() || 'global',
      vertexBackups: isV() ? selectedIds().filter(Boolean) : [],
      model: model.value.trim(), maxTokens: Number(maxT.value) || 8000, mt8000: true, temperature: temp.value === '' ? '' : Number(temp.value),
      contextLimitTokens: contextLimit.validity.valid && contextLimit.value ? Number(contextLimit.value) : '',
      stream: streamSw.checked, viaRelay: viaRelay.checked,
      promptCache: promptCache.checked, visionInput: visionInput.checked,
      priceIn: priceIn.value === '' ? '' : Number(priceIn.value),
      priceOut: priceOut.value === '' ? '' : Number(priceOut.value),
      priceCache: priceCache.value === '' ? '' : Number(priceCache.value),
      priceCacheWrite: priceCacheWrite.value === '' ? '' : Number(priceCacheWrite.value),
      priceCacheStorage: priceCacheStorage.value === '' ? '' : Number(priceCacheStorage.value),
      currency: currency.value,
      priceMode: pMode,
      pricePerCall: perCall.value === '' ? '' : Number(perCall.value),
    });
    const refreshUrl = () => {
      const cur = read();
      if (cur.format === 'vertex') {
        try { vertexUrl.textContent = cur.apiKey ? '实际请求：' + normalizeUrl('vertex', '', cur) : ''; } catch { vertexUrl.textContent = ''; }
        return;
      }
      try {
        const f = guessFormat(cur);
        urlHint.textContent = `实际请求：${normalizeUrl(f, cur.baseUrl)}` + (cur.format === 'auto' ? `（按${FORMAT_LABEL[f]}格式猜测，测试时会自动确认）` : '');
      } catch (e) { urlHint.textContent = e.message; }
    };
    base.addEventListener('input', refreshUrl);
    fmt.addEventListener('change', () => { showFmt(); refreshUrl(); });
    region.addEventListener('input', refreshUrl);
    saText.addEventListener('input', refreshUrl);
    refreshUrl();

    // 模型列表：iPhone 上输入框自带的候选列表点不出来，所以拉到列表后弹一个可搜索的选择框
    let fetched = [];
    const setFetched = (list) => {
      fetched = list || [];
      dl.replaceChildren(...fetched.map((m) => el('option', { value: m })));
      getModels.textContent = fetched.length ? `选择模型（${fetched.length}）` : '获取模型列表';
    };
    const getModels = el('button', {
      class: 'btn small',
      onclick: async () => {
        if (!fetched.length) {
          getModels.disabled = true; getModels.textContent = '获取中…';
          try {
            setFetched(await listModels(read()));
            if (!fetched.length) toast('列表是空的，只能手动输入模型名');
          } catch (e) { toast('获取失败：' + e.message, 3500); setFetched([]); }
          getModels.disabled = false;
          if (!fetched.length) return;
        }
        const m = await pickModel(fetched, model.value.trim());
        if (m) { model.value = m; model.dispatchEvent(new Event('input')); toast('已选择 ' + m); }
      },
    }, '获取模型列表');
    const refetch = el('button', { class: 'btn small ghost', onclick: () => { setFetched([]); getModels.click(); } }, '重新获取');

    const testBtn = el('button', {
      class: 'btn primary block',
      onclick: async () => {
        testBtn.disabled = true; testBtn.textContent = '测试中…';
        log.replaceChildren();
        const rows = new Map();
        const icon = { wait: '…', ok: '✓', bad: '✗', info: 'ℹ' };
        const r = await testConnection(read(), ({ id, state, text, detail }) => {
          let row = rows.get(id);
          if (!row) { row = el('div', { class: 's' }); rows.set(id, row); log.append(row); }
          row.replaceChildren(...[el('span', { class: state, text: icon[state] + ' ' }), text,
            detail ? el('pre', { class: 'raw', text: detail }) : null].filter(Boolean));
        });
        if (r.patch) Object.assign(c, r.patch);
        if (r.ok && r.format && fmt.value === 'auto') {
          fmt.value = r.format; showFmt(); refreshUrl();
          log.append(el('div', { class: 's ok', text: `已识别为「${FORMAT_LABEL[r.format]}」格式，保存后生效。` }));
        }
        if (r.models?.length) setFetched(r.models);
        testBtn.disabled = false; testBtn.textContent = '再测一次';
      },
    }, '测试连接');

    const flexStatus = el('div', { class: 'hint', role: 'status' });
    const flexButton = !isNew && canCheckFlexTools(existing) ? el('button', {
      type: 'button', class: 'btn block',
      onclick: async () => {
        if (flexCheck) { flexCheck.abort(); return; }
        flexCheck = new AbortController();
        flexButton.textContent = '停止检测';
        let stage = '读取连接';
        try {
          const check = await checkFlexTools(existing, { signal: flexCheck.signal, onPhase: phase => {
            stage = phase === 'call' ? '第 1 步，等待模型发回工具调用' : '第 2 步，回传模拟工具结果';
            flexStatus.textContent = stage + '…';
          } });
          flexStatus.textContent = `通过。模型成功发回工具调用，也读到了工具结果（${check.viaRelay ? '服务器转发' : '直连'} · ${check.stream ? '流式请求' : '非流式请求'}）。`;
        } catch (error) { flexStatus.textContent = stage + ' · ' + error.message; }
        finally {
          flexCheck = null;
          flexButton.textContent = '检测工具调用';
        }
      },
    }, '检测工具调用') : null;

    const relayWarning = el('small');

    s.body.append(
      el('div', { class: 'field' }, el('label', { text: '名称' }), name),
      el('div', { class: 'field' }, el('label', { text: '接口格式' }), fmt,
        el('div', { class: 'hint', text: '不确定就选“自动识别”，测试时会自己判断。用 Google 的服务账号 JSON 就选“Google Vertex AI”。' })),
      (baseField.append(el('label', { text: '接口地址' }), base, urlHint,
        el('div', { class: 'hint', text: '中转站一般填到 /v1 为止。官方 Claude 留空并把格式选成“Claude 原生”。' })), baseField),
      (keyField.append(el('label', { text: 'API 密钥' }), el('div', { class: 'row', style: { flexWrap: 'nowrap' } }, key, showKey),
        el('div', { class: 'hint', text: '只存在这台设备上，普通备份不会带出去。' })), keyField),
      saField, regionField,
      el('div', { class: 'field' }, el('label', { text: '模型名' }), model, dl,
        el('div', { class: 'row', style: { marginTop: '6px' } }, getModels, refetch),
        duplicate ? el('div', { class: 'hint' }, '已沿用原连接的凭证。选好模型后保存副本。') : null),
      backupFields,
      el('div', { class: 'row', style: { alignItems: 'flex-start', flexWrap: 'nowrap' } },
        el('div', { class: 'field', style: { flex: 1 } }, el('label', { text: '输出上限' }), maxT,
          el('div', { class: 'hint', text: '每轮最多写多少（单位是 token）。一章加弹幕和选项常要 5000 左右；开了思考的模型思考也算在里面，可以再调大。太小会写不到选项。' })),
        el('div', { class: 'field', style: { flex: 1 } }, el('label', { text: '温度' }), temp,
          el('div', { class: 'hint', text: '留空 = 模型默认。部分新模型不接受自定义温度。' }))
      ),
      el('div', { class: 'field' }, el('label', {}, '日常聊天上下文硬上限（可选）', contextLimit),
        el('div', { class: 'hint' }, '只在已知这条线路的输入加输出上限时填写，单位为 Token。')),
      el('div', { class: 'section-title', text: '价格（可选，用来算花费）' }),
      el('div', { class: 'field' }, el('label', { text: '计价方式' }), pModeSeg, modeHint),
      (callBox.append(el('div', { class: 'field' }, el('label', { text: '每次多少钱' }), perCall)), callBox),
      (tokenBox.append(el('div', { class: 'row', style: { alignItems: 'flex-start', flexWrap: 'nowrap' } },
        el('div', { class: 'field', style: { flex: 1 } }, el('label', { text: '输入价' }), priceIn),
        el('div', { class: 'field', style: { flex: 1 } }, el('label', { text: '输出价' }), priceOut),
        el('div', { class: 'field', style: { flex: 1 } }, el('label', { text: '缓存命中价' }), priceCache)), cachePriceField), tokenBox),
      el('div', { class: 'field' }, el('label', { text: '货币' }), currency),
      el('div', { class: 'switch-row' }, el('div', { class: 'lbl' }, '流式输出', el('small', { text: '边写边显示。测试提示流式有问题时再关掉。' })),
        el('label', { class: 'switch' }, streamSw, el('span'))),
      el('div', { class: 'switch-row' }, el('div', { class: 'lbl' }, '经服务器转发', relayWarning),
        el('label', { class: 'switch' }, viaRelay, el('span'))),
      el('div', { class: 'switch-row' }, el('div', { class: 'lbl' }, '正文提示缓存', el('small', { text: '适用于官方 Claude 和支持显式缓存的 Vertex Gemini。Google 会把固定前缀保存约 5 分钟，并可能收取存储费。' })),
        el('label', { class: 'switch' }, promptCache, el('span'))),
      el('div', { class: 'switch-row' }, el('div', { class: 'lbl' }, '日常聊天图片输入',
        el('small', { text: '确认当前模型和线路接受图片后启用。支持 OpenAI 兼容（含 Requesty）和 Vertex。' })),
        el('label', { class: 'switch' }, visionInput, el('span'))),
      el('div', { style: { marginTop: '12px' } }, testBtn),
      log,
      flexButton && el('div', { style: { marginTop: '12px' } }, flexButton,
        el('div', { class: 'hint' }, '使用已保存的这条 API 连接，最多发送两次虚构测试请求。'), flexStatus)
    );
    showMode();
    showFmt();

    const save = el('button', {
      class: 'btn primary',
      onclick: async () => {
        const v = read();
        if (!v.apiKey || !v.model) { toast(v.format === 'vertex' ? '服务账号 JSON 和模型名都要填' : '密钥和模型名都要填'); return; }
        if (v.format === 'vertex') { try { parseServiceAccount(v.apiKey); } catch (e) { toast(e.message, 3500); return; } }
        if (new Set(v.vertexBackups).size !== v.vertexBackups.length) { toast('请勿重复选择同一个备用连接'); return; }
        save.disabled = true;
        try {
          await db.put('connections', v);
          if (!duplicate && (!conns.length || !(await getDefaultConnId()))) await setDefaultConnId(v.id);
          toast(duplicate ? '连接副本已保存' : '连接已保存');
          s.close();
          draw();
        } catch { save.disabled = false; toast('保存失败，请重试'); }
      },
    }, duplicate ? '保存副本' : '保存');
    s.foot.append(...[
      isNew ? null : el('button', {
        class: 'btn danger', style: { marginRight: 'auto' },
        onclick: async () => {
          if (!confirm(`删除连接「${connLabel(c)}」？用它的故事会改用默认连接。`)) return;
          await db.del('connections', c.id);
          if ((await getDefaultConnId()) === c.id) await setDefaultConnId(null);
          s.close(); toast('已删除'); draw();
        },
      }, '删除'),
      el('button', { class: 'btn ghost', onclick: () => s.close() }, '取消'),
      save,
    ].filter(Boolean));
  }

  // ───── 酒馆导入的包：看条目 / 删除 ─────
  function showPack(p, pm) {
    const s = sheet({ title: '📦 ' + p.name });
    s.body.append(el('div', { class: 'hint', style: { marginTop: 0 } }, `${KIND_LABEL[p.kind] || '导入'} · ${pm.length} 条 · 来自 ${p.file || '导入的文件'}。点一条可以修改；每个故事在“世界设定与规则 → 规则”里整包或逐条开关。`));
    const list = el('div', { class: 'card' });
    for (const m of pm) {
      list.append(el('div', { class: 'switch-row', style: { cursor: 'pointer' }, onclick: () => { s.close(); editModule(m); } },
        el('div', { class: 'lbl' }, m.name, el('small', { text: `${MODULE_MODES[m.mode] || ''}${m.mode === 'keyword' && m.keywords ? '：' + m.keywords.slice(0, 40) : ''} · ${m.text.length} 字${m.defaultOn === false ? ' · 原本关着' : ''}` })),
        el('span', { class: 'muted', text: '›' })));
    }
    s.body.append(list);
    s.foot.append(
      el('button', { class: 'btn danger', style: { marginRight: 'auto' }, onclick: async () => {
        if (!confirm(`删除「${p.name}」的全部 ${pm.length} 条？已经在用它的故事也会一起去掉。`)) return;
        await deleteGlobalPack(p.id);
        s.close(); toast('已删除'); draw();
      } }, '删除整包'),
      el('button', { class: 'btn primary', onclick: () => s.close() }, '关闭'));
  }

  function editModule(existing) {
    editRuleModule(existing, {
      onSave: async m => {
        const list = await getModules();
        const i = list.findIndex(x => x.id === m.id);
        if (i >= 0) list[i] = m; else list.push(m);
        await saveModules(list);
        toast(existing ? '模块已保存' : '模块已添加。记得在故事的“规则”里启用它');
        await draw();
      },
      onDelete: existing && (async m => {
        await deleteModules([m.id]);
        toast('已删除');
        await draw();
      }),
    });
  }

  // ───── 番外模板编辑 ─────
  async function editTemplate(existing) {
    const isNew = !existing;
    const t = existing ? { ...existing } : newTemplate();
    const s = sheet({ title: isNew ? '新番外模板' : '编辑番外模板' });
    const name = el('input', { type: 'text', placeholder: '例：追星论坛体、采访体·侧写' }); name.value = t.name;
    const scope = el('select');
    for (const [k, v] of Object.entries(SCOPES)) if (k !== 'follow') scope.append(el('option', { value: k }, v));
    scope.value = t.scope || 'all';
    const layout = el('select', {'aria-label':'材料排版'});
    for (const [value,label] of [['','普通正文'],['forum','论坛'],['chat','聊天'],['show','节目'],['fic','同人发布'],['report','报告']]) layout.append(el('option',{value},label));
    layout.value = t.layout || ({'论坛体':'forum','群聊记录':'chat'}[t.name]) || '';
    const text = el('textarea', { class: 'tall', placeholder: '这种形式怎么写：格式、视角、要有哪些元素、要避免什么' }); text.value = t.text; text.style.minHeight = '36vh';
    const note = el('textarea', { placeholder: '备注，只给自己看，不发给模型' }); note.value = t.note || '';
    s.body.append(
      el('div', { class: 'field' }, el('label', { text: '名字' }), name),
      el('div', { class: 'field' }, el('label', { text: '默认知情范围' }), scope, el('div', { class: 'hint', text: '写番外时可以临时改。' })),
      el('div', { class: 'field' }, el('label', { text: '材料排版' }), layout),
      el('div', { class: 'field' }, el('label', { text: '写法要求（发给模型）' }), text),
      el('div', { class: 'field' }, el('label', { text: '备注（不发给模型）' }), note));
    s.foot.append(...[
      isNew ? null : el('button', {
        class: 'btn danger', style: { marginRight: 'auto' },
        onclick: async () => {
          if (!confirm(`删除模板「${t.name}」？已经写好的番外不受影响。`)) return;
          await saveTemplates((await getTemplates()).filter((x) => x.id !== t.id)); s.close(); toast('已删除'); draw();
        },
      }, '删除'),
      el('button', { class: 'btn ghost', onclick: () => s.close() }, '取消'),
      el('button', {
        class: 'btn primary',
        onclick: async () => {
          t.name = name.value.trim(); t.scope = scope.value; t.text = text.value; t.note = note.value; t.layout = layout.value;
          if (!t.name) { toast('起个名字'); return; }
          const list = await getTemplates();
          const i = list.findIndex((x) => x.id === t.id);
          if (i >= 0) list[i] = t; else list.push(t);
          await saveTemplates(list); s.close(); toast('模板已保存'); draw();
        },
      }, '保存'),
    ].filter(Boolean));
  }

  async function editBase() {
    const s = sheet({ title: '番外通用要求' });
    const text = el('textarea', { class: 'tall' }); text.value = await getBase(); text.style.minHeight = '46vh';
    s.body.append(el('div', { class: 'field' }, text, el('div', { class: 'hint', text: '每篇番外都会带上，不管什么形式。可以把你的番外总纲贴在这里。' })));
    s.foot.append(
      el('button', { class: 'btn ghost', style: { marginRight: 'auto' }, onclick: () => { if (confirm('恢复成内置的通用要求？')) text.value = DEFAULT_BASE; } }, '恢复内置'),
      el('button', { class: 'btn ghost', onclick: () => s.close() }, '取消'),
      el('button', { class: 'btn primary', onclick: async () => { await saveBase(text.value); s.close(); toast('已保存'); } }, '保存'));
  }

  await draw();
  if (section === 'new') editConn(null);
  if (section === 'connections') requestAnimationFrame(() => document.getElementById('sec-connections')?.scrollIntoView({ block: 'start' }));
  if (section === 'fanwai') requestAnimationFrame(() => document.getElementById('sec-fanwai')?.scrollIntoView({ block: 'start' }));
  if (section === 'modules') requestAnimationFrame(() => document.getElementById('sec-modules')?.scrollIntoView({ block: 'start' }));
  return () => backupView?.abort();
}
