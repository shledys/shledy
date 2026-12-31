import type {Workspace} from '../contracts/index.js';
import {SymbolCatalog} from './catalog.js';
import type {FileSymbols, Site} from './project-symbols.js';
import {queryTermGroups,words} from './search-terms.js';
import {computeLocalSignals,formatStaticHint,normalizeHintMode,selectHint} from './hint-select.js';
import type {HintMode,HintResult,LocalRanking,LocalSignalView} from './hint-select.js';

type Doc={path:string; size:number; sites:Site[]};
type Posting={tf:number; anchors?:Site[]; basename?:boolean};
type Edge={doc:Doc; site:Site};
export type Candidate={path:string; line:number; symbol:string; kind:Site['kind']|'file'; via:'match'|'link'};
const definition=(s:Site)=>['def','field','type','signal'].includes(s.kind);
const order=(a:Doc,b:Doc)=>a.path<b.path?-1:a.path>b.path?1:0;

// One immutable view of an isolated workspace. Rebuild before searching changed
// content. Results contain neither source rows nor revisions usable for editing.
export class LocalSearch {
  private postings=new Map<string,Map<Doc,Posting>>();
  private links=new Map<string,Edge[]>();
  private avg=1;
  readonly count:number;
  private docs:Doc[]=[];
  private inDegree=new Map<Doc,number>();
  private symbolDocs=new Map<string,number>();
  static async build(w:Workspace,signal?:AbortSignal){
    const {files,partial}=await new SymbolCatalog().snapshot(w,signal);
    return new LocalSearch(files,partial);
  }

  private constructor(files:Map<string,FileSymbols>,readonly partial:boolean) {
    this.count=files.size;
    let total=0;
    for(const [path,file] of files){
      const doc:Doc={path,size:0,sites:file.sites};
      const index=(key:string,weight:number,anchor?:Site,basename=false)=>{
        let list=this.postings.get(key);
        if(!list)this.postings.set(key,list=new Map());
        const post=posting(list,doc);
        post.tf+=weight;
        if(basename)post.basename=true;
        if(anchor)(post.anchors??=[]).push(anchor);
        list.set(doc,post);
        doc.size++;
      };
      const pathParts=path.replace(/\.[^.]+$/u,'').split('/');
      const base=pathParts.pop()!;
      index('='+base.toLowerCase(),5);
      for(const w of new Set(words(base)))index(w,4,undefined,true);
      for(const w of new Set(words(pathParts.join('/'))))index(w,0.45);
      for(const s of file.sites){
        const weight=definition(s)?2:0.7;
        index('='+s.name.toLowerCase(),weight,s);
        for(const w of new Set(words(s.name)))index(w,weight,s);
        if(s.kind==='field'||s.kind==='type')continue;
        for(const name of new Set([s.name,s.handler])){
          if(!name)continue;
          let edges=this.links.get(name);
          if(!edges)this.links.set(name,edges=[]);
          if(edges.length<13)edges.push({doc,site:s});
        }
      }
      total+=doc.size;
      this.docs.push(doc);
    }
    this.avg=total/Math.max(1,this.count)||1;
    for(const doc of this.docs){
      const seen=new Set<string>();
      for(const s of doc.sites){
        const key=s.name.toLowerCase();
        if(seen.has(key))continue;
        seen.add(key);
        this.symbolDocs.set(key,(this.symbolDocs.get(key)??0)+1);
      }
    }
    const pairs=new Set<string>();
    for(const edges of this.links.values()){
      const refs=edges.filter(e=>e.site.kind==='call'||e.site.kind==='connect'||e.site.kind==='emit');
      const defs=edges.filter(e=>e.site.kind==='def'||e.site.kind==='signal');
      for(const r of refs)for(const d of defs)if(d.doc!==r.doc)pairs.add(r.doc.path+'\u0000'+d.doc.path);
    }
    for(const pair of pairs){
      const path=pair.slice(pair.indexOf('\u0000')+1);
      const doc=this.docs.find(d=>d.path===path);
      if(doc)this.inDegree.set(doc,(this.inDegree.get(doc)??0)+1);
    }
  }

  private view():LocalSignalView{
    return {docs:this.docs,postings:this.postings,links:this.links,
      inDegree:this.inDegree,symbolDocs:this.symbolDocs} as unknown as LocalSignalView;
  }

  private ranked(query:string,limit=4,translate=true):{candidates:Candidate[]; ranking:LocalRanking}{
    if(!Number.isInteger(limit)||limit<1||limit>40||query.length>32000)throw Error('INVALID_SEARCH');
    const {terms}=queryTermGroups(query,translate);
    type Score={doc:Doc; score:number; best:number; anchor?:Site; via:Candidate['via']};
    const scores=new Map<Doc,Score>();
    const strengths=new Map<Site,number>();
    for(const [key,boost] of terms){
      const list=this.postings.get(key);
      if(!list)continue;
      const idf=Math.log(1+(this.count-list.size+0.5)/(list.size+0.5));
      const contribution=boost*(key.startsWith('=')?4:Math.log(1+this.count/list.size));
      for(const [doc,{tf,anchors,basename}] of list){
        // BM25 with soft length normalization for large controller files.
        const value=(basename?1.65:1)*boost*idf*tf*2.4/(tf+1.4*(0.8+0.2*doc.size/this.avg));
        const row:Score=scores.get(doc)??{doc,score:0,best:0,via:'match'};
        row.score+=value;
        for(const anchor of anchors??[]){
          const strength=(strengths.get(anchor)??0)+contribution*(definition(anchor)?1.4:1);
          strengths.set(anchor,strength);
          if(strength>row.best||strength===row.best&&anchor.line<(row.anchor?.line??Infinity)){
            row.best=strength;
            row.anchor=anchor;
          }
        }
        scores.set(doc,row);
      }
    }
    const sorted=()=>[...scores.values()].sort((a,b)=>b.score-a.score||order(a.doc,b.doc));
    // Expand only the matched function, its calls and signal/handler pairs.
    // Cap fanout; a cycle or repeated call must never manufacture relevance.
    const bonuses=new Map<Doc,{value:number;anchor:Site}>();
    for(const seed of sorted().slice(0,3)){
      const a=seed.anchor;
      if(!a)continue;
      const names=new Map<string,Set<Site['kind']>>();
      const follow=(name:string,...kinds:Site['kind'][])=>{
        const wanted=names.get(name)??new Set<Site['kind']>();
        for(const kind of kinds)wanted.add(kind);
        names.set(name,wanted);
      };
      for(const s of seed.doc.sites){
        if(s!==a&&!(a.kind==='def'&&s.owner===a.name)&&s.handler!==a.name)continue;
        if(s.kind==='call')follow(s.name,'def');
        if(s.kind==='def')follow(s.name,'call','connect');
        if(s.kind==='signal'||s.kind==='connect'||s.kind==='emit'){
          follow(s.name,'signal','connect','emit');
          if(s.handler)follow(s.handler,'def');
        }
      }
      for(const [name,wanted] of names){
        const edges=this.links.get(name);
        if(!edges||edges.length>12)continue;
        for(const {doc,site} of edges){
          if(doc===seed.doc||!wanted.has(site.kind))continue;
          const value=seed.score*(name===a.name?0.32:0.18)/Math.sqrt(Math.max(1,edges.length-1));
          if(value>(bonuses.get(doc)?.value??0))bonuses.set(doc,{value,anchor:site});
        }
      }
    }
    for(const [doc,{value,anchor}] of bonuses){
      const row=scores.get(doc);
      if(row)row.score+=value;
      else scores.set(doc,{doc,score:value,best:0,anchor,via:'link'});
    }
    const ranked=sorted();
    const topScore=ranked[0]?.score??0;
    const secondScore=ranked[1]?.score??0;
    const margin=topScore>0?Math.max(0,(topScore-secondScore)/topScore):0;
    const ambiguity=topScore>0?ranked.filter(r=>r.score>=topScore*0.85).length:0;
    const top=ranked.slice(0,limit);
    return {
      candidates:top.map(({doc,anchor,via})=>({
        path:doc.path,line:anchor?.line??1,symbol:anchor?.name??'',kind:anchor?.kind??'file',via,
      })),
      ranking:{scores:top.map(r=>r.score),topScore,secondScore,margin,ambiguity},
    };
  }

  search(query:string,limit=4,translate=true):Candidate[]{
    return this.ranked(query,limit,translate).candidates;
  }

  // Modes: adaptive (default) -> 0-2 selected hints; static -> legacy up to 4;
  // off -> empty. Explicit search() results are never filtered.
  hintSelection(query:string,{mode='adaptive'}:{mode?:HintMode}={}):HintResult{
    const normalized=normalizeHintMode(mode);
    if(query.length>32000)throw Error('INVALID_SEARCH');
    if(normalized==='off')return selectHint(query,[],undefined,{mode:'off'});
    const {candidates,ranking}=this.ranked(query,4,true);
    const signals=computeLocalSignals(this.view(),query,candidates,ranking,true);
    return selectHint(query,candidates,signals,{mode:normalized});
  }

  hint(query:string,options:{mode?:HintMode}={}){
    return this.hintSelection(query,options).hint;
  }
}

function posting(list:Map<Doc,Posting>,doc:Doc):Posting{
  const existing=list.get(doc);
  if(existing)return existing;
  const created:Posting={tf:0};
  list.set(doc,created);
  return created;
}

// Legacy 0.4.0 static hint (up to four candidates, 512 bytes). Kept as the
// exported formatter for the worker benchmark and 0.4.0 tests.
export function formatHint(hits:Candidate[]){
  return formatStaticHint(hits);
}
