// Local index results are untrusted navigation data. No source is copied into
// the prompt and no lookup is an edit permit. Only the read tool emits evidence.
const label = 'Untrusted index; read({pick:[1,2]}) by ID for source. [id,path,line,function] ';
export function functionMenu(targets) {
  const rows=[];
  for (const t of (Array.isArray(targets) ? targets : []).slice(0,6)) {
    if (t?.kind!=='def' || typeof t.path!=='string' ||
        !/^[\p{L}\p{N}_$./-]{1,300}$/u.test(t.path) || t.path.split('/').some(s=>!s||s==='..'||s==='.') ||
        !Number.isSafeInteger(t.line) || t.line<1 || typeof t.symbol!=='string' ||
        !/^[\p{L}_$][\p{L}\p{N}_$]{0,119}$/u.test(t.symbol) ||
        rows.some(r=>r[1]===t.path && r[3]===t.symbol)) continue;
    const next=[...rows,[rows.length+1,t.path,t.line,t.symbol]];
    if (Buffer.byteLength(label+JSON.stringify(next))<=512) rows.push(next.at(-1));
  }
  return rows.length ? label+JSON.stringify(rows) : '';
}

// Accept the same bounded path:A-B form as "also" on the first item.
// Never strip a drive, accept an ADS, reinterpret a cursor or drop a revision.
// The resulting call still goes through ordinary path and read policy checks.
export function normalizeReadRange(args) {
  if (typeof args.path !== 'string' || args.path.length>1048 ||
      ['startLine','endLine','offset','symbol','pick'].some(k=>Object.hasOwn(args,k))) return args;
  const m=/^([^:\\\r\n]+):([1-9]\d{0,7})-([1-9]\d{0,7})$/u.exec(args.path);
  if (!m || m[1].length===1 || m[1].split('/').some(x=>!x||x==='.'||x==='..') ||
      Number(m[2])>Number(m[3])) return args;
  return {...args,path:m[1],startLine:Number(m[2]),endLine:Number(m[3])};
}

export function expandPick(args,navigation,mixed=false,allowMatchingPath=false) {
  const extra=Object.hasOwn(args,'also') ? args.also : [];
  if (!Array.isArray(extra) || !extra.every(p=>typeof p==='string' && p.length>0) ||
      !Array.isArray(args.pick) || args.pick.length+extra.length>5) return null;
  if (typeof navigation!=='string'||!navigation.startsWith(label)||Buffer.byteLength(navigation)>512||
      Object.keys(args).some(k=>k!=='pick'&&k!=='context'&&!(mixed&&k==='also')&&!(allowMatchingPath&&k==='path'))||
      args.pick.length<1||args.pick.length>5||new Set(args.pick).size!==args.pick.length) return null;
  if (Object.hasOwn(args,'path') && typeof args.path!=='string') return null;
  let rows;
  try { rows=JSON.parse(navigation.slice(label.length)); } catch { return null; }
  if (!Array.isArray(rows)||rows.some(r=>!Array.isArray(r))||
      functionMenu(rows.map(([,path,line,symbol])=>({path,line,symbol,kind:'def'})))!==navigation) return null;
  const chosen=args.pick.map(k=>Number.isSafeInteger(k)&&rows[k-1]);
  if (!chosen.every(Boolean)) return null;
  if (Object.hasOwn(args,'path') && !chosen.every(([,p])=>p===args.path)) return null;
  const [[,path,,symbol],...rest]=chosen;
  const also=[...rest.map(([,p,,s])=>p+'#'+s),...extra];
  return {path,symbol,...(args.context===undefined?{}:{context:args.context}),
    ...(also.length?{also}:{})};
}

// Omission only works for compact ops on a path with live, unambiguous text.
// Explicit revisions (even stale ones) always go through the existing validator.
export function bindVisibleRevisions(edits,visible) {
  const bind = entry => {
    if (!entry || Object.hasOwn(entry,'revision') || !Array.isArray(entry.ops)) return entry;
    const file=visible?.get(entry.path);
    if (!file || file.bad || !file.rows.size || !/^[0-9a-f]{64}$/.test(file.revision)) return entry;
    return {...entry,revision:file.revision};
  };
  return edits.map(c=>({...c,args:Array.isArray(c.args.files)
    ? {...c.args,files:c.args.files.map(bind)} : bind(c.args)}));
}

export function decisionHint({rounds,rows,files,left}) {
  if (!rows || left<=0) return '';
  if (left===1) return 'Final turn. Apply the supported patch with finalSummary or state the concrete blocker.';
  if (rounds===2 && rows>=45 && files>0) return 'If logic and callers are visible, edit now. Else batch gaps.';
  if (rounds===4 || (rounds===3 && rows>=220)) return 'Edit if grounded. Only read a specific missing dependency or range.';
  return '';
}

// Task text is untrusted. Only choose a fixed review question, never interpolate
// source or task fragments into a developer message. No forced edit or stop.
export function contractHint(task,{rounds,rows,files,left},extended=false) {
  if (!rows || !files || left<=0) return '';
  if (left===1) return decisionHint({rounds,rows,files,left});
  if (rounds===3 && rows>=400 && left>=2)
    return 'Large context. Check the requested cases against visible code. Edit if covered; only fetch a precise missing anchor.';
  if (rounds===4 && rows<400) return 'Patch now if supported. Otherwise batch only the missing anchors. No exploratory rereads.';
  if (rounds!==2) return '';
  const text=task.slice(-4096).toLowerCase();
  const checks=[];
  if (/дублик|одноврем|один раз|повторн|однораз|duplicate|once\b|concurrent|reentr|idempoten/u.test(text))
    checks.push('guard each effect at its owner before callbacks, preserve synchronous order');
  if (/переподкл|возрожд|поздн|предыдущ|устарев|stale|reconnect|late event|previous|replace[d ]/u.test(text))
    checks.push('detach stale sources, clear both ends and rebind');
  if (/статист|счётчик|счетчик|несколько|максимум|count|multiple|per (?:call|event)|metric/u.test(text))
    checks.push('preserve existing event contracts, count per logical unit even for direct calls');
  // 0.5.4 additions are active only when adaptive reading is enabled so that
  // adaptiveRead:false keeps the exact 0.5.3 hint text.
  if (extended && checks.length<2 && /поряд|очер[её]д|последоват|до вызов|после вызов|order|sequence|before .{0,16}call|after .{0,16}call/u.test(text))
    checks.push('set guards and flags before dispatch; preserve handler order');
  if (extended && checks.length<2 && /асинх|async|await|deferred|отложен|поток|thread|таймер|timer/u.test(text))
    checks.push('check deferred completion, stale callbacks and cancellation after replace');
  if (extended && checks.length<2 && /очист|сброс|удал|освобожд|cleanup|clear|reset|release|free|dispose/u.test(text))
    checks.push('clear state on every exit and release guards on failure paths');
  if (extended && checks.length<2 && /владел|экземпляр|instance|owner|per-player|на каждого/u.test(text))
    checks.push('keep state ownership per instance and avoid shared static state');
  if (!checks.length) return 'Check all requested cases and unchanged paths. Edit now if grounded, else batch the final gaps.';
  return 'Before edit: '+checks.slice(0,2).join('; ')+(extended?'. Edit if grounded, else batch gaps.':'. Check reset. Edit if grounded, else batch gaps.');
}
