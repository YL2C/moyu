import { stripReasoning } from './reasoning.js';
import { visionPlaceholder } from './deeptalk-images.js';

function historyUserText(turn) {
  return turn.attachments?.length && turn.attachmentOnly !== true
    ? turn.text + '\n' + visionPlaceholder(turn.attachments.length) : turn.text;
}

export const DEFAULT_CHAT_INPUT_BUDGET = 20_000;
export const DEFAULT_CHAT_MIN_ROUNDS = 10;
export const MAX_CHAT_ROUNDS = 30;
export const CHAT_IDLE_GAP = 6 * 60 * 60_000;
const RECALL_RESERVE = 1000;

export function chatInputBudget(value) {
  const number = Number(value);
  return Number.isSafeInteger(number) && number >= 1000 ? number : DEFAULT_CHAT_INPUT_BUDGET;
}

export function chatMinRounds(value) {
  const number = Number(value);
  return Number.isInteger(number) && number >= 1 && number <= MAX_CHAT_ROUNDS ? number : DEFAULT_CHAT_MIN_ROUNDS;
}

export function textTokens(text) {
  let tokens = 0;
  for (const part of text.matchAll(/[a-z]+|[0-9]+|[ \t]+|[^]/giu)) {
    const chunk = part[0];
    if (/^[a-z]/i.test(chunk)) tokens += Math.max(.6, chunk.length / 3.8);
    else if (/^[0-9]/.test(chunk)) tokens += Math.ceil(chunk.length / 3);
    else if (/^[ \t]/.test(chunk)) tokens += chunk.length / 4;
    else if (/\p{Extended_Pictographic}/u.test(chunk)) tokens += 3;
    else tokens += 1;
  }
  return Math.ceil(tokens);
}

export const activeChatReply = turn => turn?.replies?.find(reply => reply.id === turn.selectedId);
export function chatRoundReply(turn, activeSensitive) {
  if (turn.excludeContext || (turn.sensitiveTopics || []).some(topic => !activeSensitive.includes(topic))) return '';
  const reply = activeChatReply(turn);
  return reply?.status === 'done' && turn.text?.trim() && reply.text ? stripReasoning(reply.text) : '';
}

export function pendingChatOrganization(turn, known) {
  const reply = activeChatReply(turn);
  return !known.has(turn.id) && !turn.excludeContext && !!turn.text?.trim() &&
    reply?.status === 'done' && !reply.refs?.some(ref => ref.story === true);
}

export function chatInputCalibration(history, connection, format) {
  const ratios = [];
  for (const turn of history.slice().reverse()) {
    for (const reply of (turn.replies || []).slice().reverse()) {
      if (reply.webSearch || reply.visionUsed) continue;
      const base = reply.contextWindow?.baseInputTokens;
      const actual = Object.hasOwn(reply.contextWindow || {}, 'actualInputTokens')
        ? reply.contextWindow.actualInputTokens : reply.memorySearch ? null : reply.usage?.input;
      if (reply.connectionId !== connection?.id || reply.model !== connection.model || reply.format !== format ||
          reply.usage?.est !== false || !Number.isSafeInteger(actual) || actual < 100 || base < 100) continue;
      const ratio = actual / base;
      if (ratio >= .25 && ratio <= 2.5) ratios.push(ratio);
      if (ratios.length === 7) break;
    }
    if (ratios.length === 7) break;
  }
  ratios.sort((a, b) => a - b);
  return { scale: ratios.length ? ratios[Math.floor(ratios.length / 2)] : 1, samples: ratios.length };
}

export function withChatWindow(context, turns, {
  target, minRounds, hardLimit, outputLimit = 8000, calibration = {}, known = new Set(),
  pendingOutside = 0, idle = false,
} = {}) {
  const targetTokens = chatInputBudget(target);
  const minimum = chatMinRounds(minRounds);
  const { scale = 1, samples = 0 } = calibration;
  const estimate = base => Math.ceil(base * scale);
  const current = context.messages.at(-1);
  const fixed = textTokens(context.system) + textTokens(current.content) + 11;
  const reserve = Math.max(0, RECALL_RESERVE - estimate(textTokens(context.recallText || '')));
  const workingBudget = Math.floor(targetTokens * .9);
  const hardBudget = hardLimit ? Math.max(0, Math.floor(hardLimit * .9) - outputLimit) : Infinity;
  const pending = turns.filter(turn => pendingChatOrganization(turn, known));
  const eligible = [];
  for (const turn of turns) {
    const reply = chatRoundReply(turn, context.activeSensitive);
    if (reply) eligible.push({ turn, reply });
  }
  const recent = eligible.slice(-MAX_CHAT_ROUNDS);
  const floor = Math.min(minimum, recent.length);
  const floorStart = floor ? recent.at(-floor).turn : null;
  const olderPending = pendingOutside > 0 || (floorStart && turns.slice(0, turns.indexOf(floorStart))
    .some(turn => pendingChatOrganization(turn, known)));
  const idleReduced = idle && recent.length > floor && !olderPending;
  const selected = [];
  let historyBase = 0;
  let hardLimited = estimate(fixed) > hardBudget;
  for (const row of (idleReduced ? recent.slice(-floor) : recent).reverse()) {
    const tokens = textTokens(historyUserText(row.turn)) + textTokens(row.reply) + 8;
    const input = estimate(fixed + historyBase + tokens);
    if (selected.length >= floor && input + reserve > workingBudget) break;
    if (input > hardBudget) { hardLimited = true; break; }
    selected.unshift(row);
    historyBase += tokens;
  }
  const included = new Set(selected.map(row => row.turn.id));
  const outside = pendingOutside + pending.filter(turn => !included.has(turn.id)).length;
  const baseInputTokens = fixed + historyBase;
  const estimatedInputTokens = estimate(baseInputTokens);
  const pressure = !idleReduced && estimatedInputTokens + reserve >= workingBudget * .85 && olderPending;
  const organizeBefore = pressure ? floorStart?.id : outside > 0 ? selected[0]?.turn.id : undefined;
  return {
    ...context,
    messages: [...selected.flatMap(({ turn, reply }) => [{ role: 'user', content: historyUserText(turn) }, { role: 'assistant', content: reply }]), current],
    historyTurnIds: selected.map(row => row.turn.id),
    contextWindow: {
      rounds: selected.length, oldestAt: selected[0]?.turn.at ?? null, pendingOutside: outside,
      historyTokens: estimate(historyBase), estimatedInputTokens, baseInputTokens, targetTokens, minimum,
      samples, overTarget: estimatedInputTokens > targetTokens, idleReduced, hardLimited,
      ...(hardLimit && { hardLimit }), ...(estimate(fixed) > hardBudget && { hardBlocked: true }),
    },
    organizeBefore,
  };
}
