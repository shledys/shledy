const ANSI_RE = /\x1b(?:\][^\x07\x1b]*(?:\x07|\x1b\\)|_[^\x07\x1b]*(?:\x07|\x1b\\)|\[[0-?]*[ -/]*[@-~]|[@-Z\\-_])/g;

function shouldColor(color) {
  if (color === false) return false;
  if (process.env.NO_COLOR !== undefined && process.env.NO_COLOR !== '') return false;
  return Boolean(color);
}

function ansi(code, text, color) {
  const s = String(text ?? '');
  if (!shouldColor(color) || !s) return s;
  return `\x1b[${code}m${s}\x1b[0m`;
}

const style = {
  bold: (s, c) => ansi('1', s, c),
  dim: (s, c) => ansi('2', s, c),
  cyan: (s, c) => ansi('36', s, c),
  cyanBold: (s, c) => ansi('1;36', s, c),
  green: (s, c) => ansi('32', s, c),
  red: (s, c) => ansi('31', s, c),
  yellow: (s, c) => ansi('33', s, c),
  magenta: (s, c) => ansi('35', s, c),
  whiteBold: (s, c) => ansi('1;37', s, c),
};

export function stripAnsi(s) {
  return String(s ?? '').replace(ANSI_RE, '');
}

function visibleLen(s) {
  return stripAnsi(s).length;
}

function formatBytes(bytes) {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) return '0B';
  if (bytes < 1024) return `${Math.round(bytes)}B`;
  return `${(bytes / 1024).toFixed(1)}KB`;
}

function computeCredits(tokens) {
  if (!tokens ||
      typeof tokens.uncached !== 'number' || !Number.isFinite(tokens.uncached) ||
      typeof tokens.cached !== 'number' || !Number.isFinite(tokens.cached) ||
      typeof tokens.output !== 'number' || !Number.isFinite(tokens.output)) {
    return null;
  }
  return (20 * tokens.uncached + tokens.cached + 100 * tokens.output) / 400000;
}

function renderBox(title, bodyLines, { color = true, minWidth = 56 } = {}) {
  const contentWidths = bodyLines.map(visibleLen);
  const titleLen = title ? visibleLen(title) + 2 : 0;
  const innerWidth = Math.max(minWidth, titleLen + 2, ...contentWidths);

  let top;
  if (title) {
    const padRight = Math.max(1, innerWidth - visibleLen(title) - 1);
    top = style.cyan('╭─ ', color) + title + style.cyan(` ${'─'.repeat(padRight)}╮`, color);
  } else {
    top = style.cyan(`╭${'─'.repeat(innerWidth + 2)}╮`, color);
  }

  const rows = bodyLines.map((line) => {
    const pad = Math.max(0, innerWidth - visibleLen(line));
    return `${style.cyan('│', color)} ${line}${' '.repeat(pad)} ${style.cyan('│', color)}`;
  });

  const bottom = style.cyan(`╰${'─'.repeat(innerWidth + 2)}╯`, color);
  return [top, ...rows, bottom].join('\n');
}

export function renderHeader({
  version = '0.11.0-alpha.1',
  model = 'unknown',
  effort = 'medium',
  modeLabel = 'ChatGPT SIWC',
  workspaceName,
  sessionId,
  color = true,
} = {}) {
  const title = style.cyanBold(`SHLEDY · v${version}`, color);
  const badge = style.magenta(`[${modeLabel}]`, color);
  const line1 = `${style.whiteBold(`SHLEDY · v${version}`, color)}  ${badge}`;

  const meta = [
    `${style.dim('model:', color)} ${style.cyan(model, color)}`,
    `${style.dim('effort:', color)} ${style.yellow(effort, color)}`,
  ];
  if (workspaceName) {
    meta.push(`${style.dim('workspace:', color)} ${style.green(workspaceName, color)}`);
  }
  const lines = [line1, meta.join(style.dim(' · ', color))];

  if (sessionId) {
    lines.push(`${style.dim('session:', color)} ${style.dim(sessionId, color)}`);
  }

  return renderBox(title, lines, { color, minWidth: 58 });
}

export function renderStep(event, { color = true } = {}) {
  if (!event || typeof event !== 'object') return '';
  const ms = typeof event.ms === 'number' && Number.isFinite(event.ms)
    ? style.dim(` ${event.ms}ms`, color)
    : '';

  if (event.type === 'request') {
    const ord = event.ordinal ?? '?';
    const bytes = typeof event.bytes === 'number' ? formatBytes(event.bytes) : '0B';
    return `${style.cyan('▸', color)} ${style.bold(`req #${ord}`, color)} ${style.dim(bytes, color)}${ms}`;
  }

  if (event.type === 'tool') {
    const name = event.name ?? 'tool';
    const status = String(event.status ?? 'unknown');
    const ok = status === 'ok' || status === 'applied' || status === 'passed';
    const bad = status === 'rejected' || status === 'error' || status === 'failed' || status === 'unknown';
    const icon = ok ? style.green('✓', color) : bad ? style.red('✗', color) : style.yellow('•', color);
    const statusStyled = ok ? style.green(status, color) : bad ? style.red(status, color) : style.yellow(status, color);
    const extras = [];
    if (event.mode && event.mode !== name) extras.push(event.mode);
    if (typeof event.batch === 'number' && event.batch > 1) extras.push(`batch=${event.batch}`);
    if (typeof event.bytes === 'number') extras.push(formatBytes(event.bytes));
    const suffix = extras.length ? ` ${style.dim(extras.join(' · '), color)}` : '';
    return `${icon} ${style.bold(`tool ${name}`, color)} (${statusStyled})${suffix}${ms}`;
  }

  if (event.type === 'dedup') {
    const saved = formatBytes(event.savedBytes ?? 0);
    const omitted = event.omittedLines ?? 0;
    return `${style.cyan('⊘', color)} ${style.bold('dedup', color)} ${style.dim(`saved ${saved} · omitted ${omitted}L`, color)}${ms}`;
  }

  if (event.type === 'compact') {
    const saved = formatBytes(event.savedBytes ?? 0);
    const masked = event.maskedCount ?? 0;
    return `${style.magenta('⟳', color)} ${style.bold('compact', color)} ${style.dim(`saved ${saved} · masked ${masked}`, color)}${ms}`;
  }

  if (event.type === 'progress') {
    const kind = event.kind ?? 'continue';
    const used = event.used ?? 0;
    const left = event.left ?? 0;
    const rows = event.rows ?? 0;
    const files = event.files ?? 0;
    return `${style.yellow('⋯', color)} ${style.dim(`progress ${kind} · used=${used} left=${left} · ${rows}L/${files}F`, color)}${ms}`;
  }

  return `${style.dim('•', color)} ${style.dim(String(event.type ?? 'event'), color)}${ms}`;
}

export function renderDiff(diff, { color = true, maxLines = 120 } = {}) {
  const raw = String(diff ?? '');
  if (!raw.trim()) return '';
  const allLines = raw.replace(/\r\n/g, '\n').replace(/\n$/, '').split('\n');
  const limit = Number.isInteger(maxLines) && maxLines > 0 ? maxLines : 120;
  const truncated = allLines.length > limit;
  const visible = truncated ? allLines.slice(0, limit) : allLines;

  const rendered = visible.map((line) => {
    if (line.startsWith('diff --git ')) return style.cyanBold(line, color);
    if (line.startsWith('@@')) return style.magenta(line, color);
    if (line.startsWith('+++')) return style.green(line, color);
    if (line.startsWith('---')) return style.red(line, color);
    if (line.startsWith('+')) return style.green(line, color);
    if (line.startsWith('-')) return style.red(line, color);
    if (line.startsWith('index ') || line.startsWith('new file ') || line.startsWith('deleted file ')) {
      return style.dim(line, color);
    }
    return line;
  });

  if (truncated) {
    const omitted = allLines.length - limit;
    rendered.push(
      style.yellow(`... truncated ${omitted} more line(s) (showing ${limit} of ${allLines.length})`, color),
    );
  }

  return rendered.join('\n');
}

function renderCacheBar(cachePercent, color) {
  if (typeof cachePercent !== 'number' || !Number.isFinite(cachePercent)) {
    return `${style.dim('░'.repeat(10), color)} ${style.dim('n/a', color)}`;
  }
  const clamped = Math.max(0, Math.min(100, cachePercent));
  const filled = Math.round(clamped / 10);
  const empty = 10 - filled;
  const bar = style.green('█'.repeat(filled), color) + style.dim('░'.repeat(empty), color);
  return `${bar} ${style.cyan(`${clamped.toFixed(1)}%`, color)}`;
}

export function renderStatusCard({
  sessionId = 'n/a',
  model = 'unknown',
  effort = 'medium',
  attempts = 0,
  tokens = null,
  credits = undefined,
  cachePercent = undefined,
  changed = false,
  filesCount = 0,
  insertions = 0,
  deletions = 0,
  verification = 'unverified',
  color = true,
} = {}) {
  const effectiveCache = cachePercent !== undefined ? cachePercent : (tokens?.cachePercent ?? null);
  const effectiveCredits = credits !== undefined ? credits : computeCredits(tokens);
  const credStr = typeof effectiveCredits === 'number' && Number.isFinite(effectiveCredits)
    ? style.yellow(effectiveCredits.toFixed(6), color)
    : style.dim('n/a', color);

  const tokStr = tokens && tokens.total !== null && tokens.total !== undefined
    ? `total=${tokens.total} cached=${tokens.cached ?? 0} uncached=${tokens.uncached ?? 0} out=${tokens.output ?? 0}`
    : 'n/a';

  const changeStr = changed
    ? `${style.green('changed', color)} (${filesCount} file(s) ${style.green(`+${insertions}`, color)}/${style.red(`-${deletions}`, color)})`
    : style.dim('clean', color);

  const verifyStr = verification === 'passed'
    ? style.green(verification, color)
    : verification === 'failed'
      ? style.red(verification, color)
      : style.yellow(verification, color);

  const lines = [
    `${style.dim('session:', color)} ${sessionId}`,
    `${style.dim('model:', color)} ${style.cyan(model, color)}  ${style.dim('effort:', color)} ${style.yellow(effort, color)}  ${style.dim('attempts:', color)} ${attempts}`,
    `${style.dim('tokens:', color)} ${tokStr}`,
    `${style.dim('cache:', color)}  ${renderCacheBar(effectiveCache, color)}  ${style.dim('credits:', color)} ${credStr}`,
    `${style.dim('patch:', color)}  ${changeStr}  ${style.dim('verify:', color)} ${verifyStr}`,
  ];

  return renderBox(style.cyanBold('STATUS', color), lines, { color, minWidth: 58 });
}
