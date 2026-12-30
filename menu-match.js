/* 媒体のメニューと、レジ（ダイニー）の商品を結ぶ決まり（2026-12-30）。画面（menus.html）と試験が、このファイルを使う。
   レジの1つ = { n: 商品名, c: 分類, l: ランチの時間に売れた物か, q: 売れた数, p: いちばん多い税込の単価 }。
   値段の正しさはここでは決めない（媒体とレジのどちらが正しいかは、人が見て決める）。 */
export const KIND={food:"料理",drink:"飲み物",lunch:"ランチ"};
export const MEDIA_NAMES={tabelog:"食べログ",retty:"Retty"};
const nf=s=>String(s??"").normalize("NFKC").toLowerCase();
/* 名前の、書き方だけの違いをなくす: 【飾り】（産地など）・番号・焼酎の「芋)」・記号・ひらがなとカタカナ */
export function keyOf(name){
  const all=nf(name).replace(/^\s*\d+\s*[.．、]\s*/,"").replace(/^\s*(芋|麦|米|黒糖|そば)\s*\)/,"");
  const tidy=s=>[...s.replace(/[ァ-ヶ]/g,c=>String.fromCharCode(c.charCodeAt(0)-96))].join("").replace(/[\s・、。,.!?'’‘`★☆◆◇『』「」"”“\-/~〜&+()【】〈〉:：×x]/g,"");
  return tidy(all.replace(/【[^】]*】|\([^)]*\)|〈[^〉]*〉|~[^~]*~|〜[^〜]*〜/g,""))||tidy(all);
}
/* 「（2本）」「5個」など、いくつ分の値段か。書いてなければ 0 */
export const unitOf=name=>{const m=/(\d+)\s*(本|個|枚|人前|貫|杯)/.exec(nf(name));return m?+m[1]:0;};
const pairs=s=>new Set(s.length<2?[s]:[...s].slice(1).map((c,i)=>[...s][i]+c));
export function near(a,b){const A=pairs(a),B=pairs(b);let n=0;for(const x of A)if(B.has(x))n++;return 2*n/(A.size+B.size);}
export const linkKey=(kind,name)=>(kind==="lunch"?"l:":"")+keyOf(name);
const yen=v=>{const n=Number(String(v??"").replace(/[^\d.]/g,""));return n>0?Math.round(n):null;};

/* shop = { storeId, media: { tabelog: { at, list }, … } }、register = レジの並び、links = [{ store_id, name_key, pos_name }]
   戻り値: 1品1行 { kind, head, name, id, prices: { 媒体: 円か null }, pos, state, guess, apart }
     state: same 同じ／diff 値段が違う／unit 本数などが違うかも／guess 名前を確かめる／none レジに無い（twin: 同じ名前の品があって見分けられない）／skip レジに無いと人が決めた
     apart: 媒体どうしで値段が違う */
export function matchShop(shop,register,links){
  const by=new Map();for(const r of register||[]){const k=keyOf(r.n);if(k)(by.get(k)||by.set(k,[]).get(k)).push(r);}
  const best=(xs,kind,ps)=>[...xs].sort((a,b)=>((b.l===(kind==="lunch"))-(a.l===(kind==="lunch")))||(ps.includes(b.p)-ps.includes(a.p))||b.q-a.q)[0];
  const said=k=>{const own=(links||[]).find(x=>x.name_key===k&&x.store_id===shop.storeId);if(own)return own;
    return (links||[]).find(x=>x.name_key===k&&x.pos_name&&by.has(keyOf(x.pos_name)))||null;}; // ほかの店で決めた結び付きは、その商品がこの店のレジにもあるときだけ使う
  const rows=[],at=new Map();
  for(const [m,x] of Object.entries(shop.media||{}))for(const p of x?.list||[])for(const g of p.rows)for(const i of g.items){
    const k=linkKey(p.kind,i.name),id=p.kind+"|"+k;let r=at.get(id);
    if(!r||r.prices[m]!==undefined&&r.prices[m]!==yen(i.price)){r={kind:p.kind,head:g.head,name:i.name,id:r?id+"|"+i.price:id,key:k,prices:{}};rows.push(r);if(!at.has(id))at.set(id,r);}
    r.prices[m]=yen(i.price);
  }
  for(const r of rows){
    const ps=Object.values(r.prices).filter(Boolean),k=keyOf(r.name),l=said(r.key);
    r.apart=new Set(ps).size>1;r.pos=null;r.guess=null;
    if(l&&!l.pos_name){r.state="skip";continue;}
    const xs=l?by.get(keyOf(l.pos_name)):by.get(k);
    if(xs?.length)r.pos=best(xs,r.kind,ps);
    else{
      let top=null;for(const [q,ys] of by){const s=near(k,q);if(s>=.5&&(!top||s>top.s))top={s,pos:best(ys,r.kind,ps)};}
      // 名前が似ていて、どれかの媒体と値段も同じなら、同じ物とみなす
      if(top&&ps.length&&(ps.every(p=>p===top.pos.p)||top.s>=.6&&ps.includes(top.pos.p)))r.pos=top.pos;else if(top&&top.s>=.6){r.guess=top.pos;r.state="guess";continue;}
    }
    if(!r.pos){r.state="none";continue;}
    if(!ps.length||ps.every(p=>p===r.pos.p)){r.state="same";continue;}
    const a=unitOf(r.name)||1,b=unitOf(r.pos.n)||1;
    r.state=a===b||ps.includes(r.pos.p)?"diff":ps.every(p=>p*b===r.pos.p*a)?"same":"unit";
  }
  // 同じ名前の品が2つあって、片方の値段がレジと合うとき（もつ鍋と鶏鍋の「王道の白」など）: もう片方は、レジと見分けられないので「違う」と言わない
  const sure=r=>r.state==="same"||r.state==="diff"&&Object.values(r.prices).includes(r.pos.p);
  for(const r of rows)if(r.state==="diff"&&!sure(r)&&rows.some(x=>x!==r&&x.kind===r.kind&&x.key===r.key&&sure(x))){r.state="none";r.pos=null;r.twin=true;}
  return rows;
}
export const countOf=rows=>({diff:rows.filter(r=>r.state==="diff"||r.state==="unit"||r.apart).length,ask:rows.filter(r=>r.state==="guess").length,all:rows.length});
