// Accept a bounded PNG frame and retain only the chunks needed to decode its pixels.
export const PREVIEW_SOURCE_BYTES=1024*1024;
export const PREVIEW_BYTES=192*1024;
export const PREVIEW_PARTS=3;

export function pngPreview(input:ArrayBuffer|Uint8Array|string) {
  if (typeof input==='string' || input.byteLength<45 || input.byteLength>PREVIEW_BYTES) return null;
  const bytes=input instanceof Uint8Array ? input : new Uint8Array(input);
  const view=new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength);
  if (view.getUint32(0)!==0x89504e47 || view.getUint32(4)!==0x0d0a1a0a ||
      view.getUint32(8)!==13 || view.getUint32(12)!==0x49484452) return null;
  const width=view.getUint32(16),height=view.getUint32(20);
  if (!width || !height || width>1024 || height>1024) return null;
  const output=new Uint8Array(bytes.length);
  output.set(bytes.subarray(0,8));
  let size=8,seenData=false;
  for (let at=8;at+12<=bytes.length;) {
    const length=view.getUint32(at);
    const end=at+12+length;
    if (end>bytes.length) return null;
    const kind=view.getUint32(at+4);
    const imageData=kind===0x49444154;
    const final=kind===0x49454e44;
    if (kind===0x49484452 && at!==8) return null;
    if (final && (!seenData || length || end!==bytes.length)) return null;
    if (imageData || final || [0x49484452,0x504c5445,0x74524e53].includes(kind)) {
      output.set(bytes.subarray(at,end),size);
      size+=end-at;
    } else if (!(bytes[at+4] & 32)) return null; // Unknown critical chunk.
    if (final) return {bytes:output.slice(0,size),width,height};
    seenData ||= imageData && length>0;
    at=end;
  }
  return null;
}
