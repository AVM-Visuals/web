/* Jednoduchý ZIP bez komprese (fotky se už komprimovat nedají) – stáhne soubory a složí je do jednoho archivu. */
(function(){
var T=new Uint32Array(256);for(var n=0;n<256;n++){var c=n;for(var k=0;k<8;k++)c=c&1?0xEDB88320^(c>>>1):c>>>1;T[n]=c>>>0}
function crc(b){var c=0xFFFFFFFF;for(var i=0;i<b.length;i++)c=T[(c^b[i])&255]^(c>>>8);return(c^0xFFFFFFFF)>>>0}
function dosTime(d){return{t:(d.getHours()<<11)|(d.getMinutes()<<5)|(d.getSeconds()>>1),d:((d.getFullYear()-1980)<<9)|((d.getMonth()+1)<<5)|d.getDate()}}
window.avmZip=function(files,progress){
  var parts=[],central=[],off=0,i=0,dt=dosTime(new Date()),enc=new TextEncoder();
  function next(){
    if(i>=files.length)return Promise.resolve(finish());
    var f=files[i];progress&&progress(i+1,files.length);
    return fetch(f.url).then(function(r){if(!r.ok)throw new Error('http '+r.status);return r.arrayBuffer()}).then(function(ab){
      var data=new Uint8Array(ab),nm=enc.encode(f.name),c=crc(data),h=new DataView(new ArrayBuffer(30));
      h.setUint32(0,0x04034b50,true);h.setUint16(4,20,true);h.setUint16(6,0x0800,true);h.setUint16(8,0,true);h.setUint16(10,dt.t,true);h.setUint16(12,dt.d,true);
      h.setUint32(14,c,true);h.setUint32(18,data.length,true);h.setUint32(22,data.length,true);h.setUint16(26,nm.length,true);h.setUint16(28,0,true);
      parts.push(h.buffer,nm,data);
      var cd=new DataView(new ArrayBuffer(46));
      cd.setUint32(0,0x02014b50,true);cd.setUint16(4,20,true);cd.setUint16(6,20,true);cd.setUint16(8,0x0800,true);cd.setUint16(10,0,true);cd.setUint16(12,dt.t,true);cd.setUint16(14,dt.d,true);
      cd.setUint32(16,c,true);cd.setUint32(20,data.length,true);cd.setUint32(24,data.length,true);cd.setUint16(28,nm.length,true);cd.setUint32(42,off,true);
      central.push(cd.buffer,nm);off+=30+nm.length+data.length;i++;return next()})}
  function finish(){var size=central.reduce(function(s,b){return s+(b.byteLength||b.length)},0),e=new DataView(new ArrayBuffer(22));
    e.setUint32(0,0x06054b50,true);e.setUint16(8,files.length,true);e.setUint16(10,files.length,true);e.setUint32(12,size,true);e.setUint32(16,off,true);
    return new Blob(parts.concat(central,[e.buffer]),{type:'application/zip'})}
  return next()};
})();
