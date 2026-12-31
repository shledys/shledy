/** Numeric-only, serializer-side counts comparing *full* UTF-8 input item values.
 * Partial byte-prefix equality and server token reuse are different concepts. */
export type FocusedWire={inputBytes:number;envelopeBytes:number;repeatedInputBytes:number|null;newInputBytes:number|null;
 repeatedInputItems:number|null;repeatedResultItems:number|null;newResultItems:number|null;repeatedResultBytes:number|null;newResultBytes:number|null;
 instructionsStable:boolean|null;baseInstructionsStable?:boolean|null;windowChanged:boolean|null;noteOnWire:boolean;newNoteOnWire:boolean};
export const fixedNoteItem=(v:unknown,text:string):boolean=>{
 if(!v||typeof v!=='object'||Array.isArray(v))return false;const x=v as Record<string,unknown>;
 return x.type==='message'&&x.role==='developer'&&x.content===text;
};
const n=(x:unknown):x is number=>typeof x==='number'&&Number.isSafeInteger(x)&&x>=0;
export function readFocusedWire(x:unknown,wireBytes:number,items:number):FocusedWire|undefined{
 if(!x||typeof x!=='object'||Array.isArray(x))return;const q=x as Record<string,unknown>;
 const {inputBytes,envelopeBytes,repeatedInputBytes,newInputBytes,repeatedInputItems,repeatedResultItems,newResultItems,repeatedResultBytes,newResultBytes,instructionsStable,windowChanged,noteOnWire,newNoteOnWire}=q;
 if(!n(inputBytes)||!n(envelopeBytes)||inputBytes>wireBytes||envelopeBytes!==wireBytes-inputBytes||
  !(instructionsStable===null||typeof instructionsStable==='boolean')||!(windowChanged===null||typeof windowChanged==='boolean')||
  typeof noteOnWire!=='boolean'||typeof newNoteOnWire!=='boolean'||(newNoteOnWire&&!noteOnWire))return;
 if(q.baseInstructionsStable!==undefined&&q.baseInstructionsStable!==null&&typeof q.baseInstructionsStable!=='boolean')return;
 const unknown=repeatedInputBytes===null;
 if(unknown){if([newInputBytes,repeatedInputItems,repeatedResultItems,newResultItems,repeatedResultBytes,newResultBytes].some(v=>v!==null))return;}
 else if(!n(repeatedInputBytes)||!n(newInputBytes)||!n(repeatedInputItems)||!n(repeatedResultItems)||!n(newResultItems)||!n(repeatedResultBytes)||!n(newResultBytes)||
  repeatedInputBytes>inputBytes||newInputBytes!==inputBytes-repeatedInputBytes||repeatedInputItems>items||repeatedResultItems>repeatedInputItems||newResultItems>items-repeatedInputItems||
  repeatedResultBytes>repeatedInputBytes||newResultBytes>newInputBytes)return;
 return {inputBytes,envelopeBytes,repeatedInputBytes,noteOnWire,newNoteOnWire,instructionsStable,windowChanged,...(q.baseInstructionsStable===undefined?{}:{baseInstructionsStable:q.baseInstructionsStable as boolean|null}),
  newInputBytes:newInputBytes as number|null,repeatedInputItems:repeatedInputItems as number|null,repeatedResultItems:repeatedResultItems as number|null,
  newResultItems:newResultItems as number|null,repeatedResultBytes:repeatedResultBytes as number|null,newResultBytes:newResultBytes as number|null};
}
