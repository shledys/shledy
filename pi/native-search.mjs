import {createRequire} from 'node:module';
import {initialSources} from '../dist/src/index/catalog.js';
import {searchVocabulary} from '../dist/src/index/search-terms.js';
import {normalizeHintMode,selectHint} from '../dist/src/index/hint-select.js';
import {withSnapshot} from './offline-search.mjs';

// Fixed application-relative module. Never load a binary from the inspected tree.
const search=createRequire(import.meta.url)('../native/search/target/release/shledy-native.node');
const vocabulary=searchVocabulary();

// hints: 'adaptive' (default) | 'static' (0.4.0, up to 4 candidates) | 'off'.
// Rust returns complete ranked candidates plus advisory signals; the shared TS
// selector chooses the hint message. Older {limit,audit,signal} callers keep
// working and now receive the adaptive default.
export function nativeSearch(entries,incomplete,queries,{limit=4,audit=false,signal,hints='adaptive',targets=false,linked=false}={}){
  const mode=normalizeHintMode(hints);
  const {sources,partial}=initialSources(entries,incomplete,signal);
  const result=JSON.parse(search(JSON.stringify({sources,vocabulary,queries,limit,audit,targets,linked})));
  signal?.throwIfAborted();
  result.partial||=partial;
  result.hints=mode;
  for(const [i,row] of result.results.entries()){
    const {hint,...selection}=selectHint(queries[i],row.candidates,row.signals,{mode});
    row.hint=hint;
    row.selection=selection;
  }
  return result;
}
export function previewNative(root,q,{hints='adaptive',limit=4}={}){
  let output;
  return withSnapshot(root,()=>output,(entries,partial)=>{
    const index=nativeSearch(entries,partial,[q],{hints,limit});
    const {candidates,hint,selection}=index.results[0];
    output={offline:true,files:index.files,partial:index.partial,candidates,hint,selection};
  });
}
