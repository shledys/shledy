/** First-party observations; no repository content and no additional permissions. */
export const EFFICIENCY_NOTE = 'Local budget note: recent lookups repeated earlier results. If the edit is justified, leave room to verify; otherwise identify the missing evidence.';
export const FOCUSED_ACTION_NOTE = 'Local progress note (advisory): a revisioned target is visible; recent research has not expanded the needed evidence. If justified, change it now within permissions; otherwise identify the specific missing evidence. Leave room for permitted checks.';

/** Bounded, first-party advisory notes; not a readiness oracle or a grant of permission. */
export const DIRECTED_EDIT_NOTE = 'Local progress (advisory): revision-bound target text is available and recent reads largely repeat it. If the required change is justified, use an exact edit now; otherwise obtain the specific missing evidence. Respect permissions and remaining checks.';
export const DIRECTED_EVIDENCE_NOTE = 'Local progress (advisory): target evidence is missing or incomplete. Locate the exact target, then read only the missing revisioned range in the current window. Do not edit unseen text or repeat broad searches without a specific reason.';
export const DIRECTED_FINISH_NOTE = 'Local progress (advisory): an edit receipt is confirmed. Check remaining requested obligations against the receipt and known evidence. Run only permitted, necessary checks; if all required work is done, give the result and its actual verification status without redundant reading. A patch alone does not prove correctness.';
export const DIRECTED_NOTES={edit:DIRECTED_EDIT_NOTE,evidence:DIRECTED_EVIDENCE_NOTE,finish:DIRECTED_FINISH_NOTE} as const;
export type DirectedNoteKind=keyof typeof DIRECTED_NOTES;
export function directedNoteKind(item:unknown):DirectedNoteKind|undefined{
 if(typeof item!=='object'||item===null||Array.isArray(item))return;
 const i=item as Record<string,unknown>;
 if(i.type!=='message'||i.role!=='developer')return;
 return (Object.keys(DIRECTED_NOTES) as DirectedNoteKind[]).find(k=>DIRECTED_NOTES[k]===i.content);
}
export const isDirectedNote=(item:unknown)=>directedNoteKind(item)!==undefined;

