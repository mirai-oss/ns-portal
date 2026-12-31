/* 媒体のメニューと、レジ（ダイニー）の商品を結ぶ決まり（2026-12-30）。画面（menus.html）と試験が、このファイルを使う。
   レジの1つ = { i: 商品の番号, n: 商品名, s: お店用の名前, c: 分類, k: food/drink/lunch, p: 税込の値段（端数は切り捨て）, v: お客様の注文画面に出しているか, q: 60日で売れた数, d: 最後に売れた日, note: 説明 }。
   正しいのはレジ（2026-12-31 社長「レジの商品が正本」）。割り方（水割りなど）はダイニーの「オプション」にあり、商品の一覧には初めから入っていない。 */
export const KIND={food:"料理",drink:"飲み物",lunch:"ランチ"};
export const MEDIA_NAMES={tabelog:"食べログ",retty:"Retty",google:"Google"};
const nf=s=>String(s??"").normalize("NFKC").toLowerCase();
/* 名前の、書き方だけの違いをなくす: 【飾り】（産地など）・番号・焼酎の「芋)」・記号・ひらがなとカタカナ */
export function keyOf(name){
  const all=nf(name).replace(/([一二三四五六七八九])(?=(種|点|本|個|切))/g,c=>"一二三四五六七八九".indexOf(c)+1).replace(/(\d)\s*点/g,"$1種").replace(/盛り?合わ?せ|もり合わせ|盛り|もり(?=[\s)）】]|$)/g,"盛").replace(/搾/g,"絞").replace(/枝豆/g,"えだまめ").replace(/^\s*\d+\s*[.．、]\s*/,"").replace(/^\s*(芋|麦|米|黒糖|そば)\s*\)/,"");
  const tidy=s=>[...s.replace(/[ァ-ヶ]/g,c=>String.fromCharCode(c.charCodeAt(0)-96))].join("").replace(/[\s・、。,.!?'’‘`★☆◆◇『』「」"”“\-/~〜&+()【】〈〉:：×x]/g,"");
  return tidy(all.replace(/【[^】]*】|\([^)]*\)|〈[^〉]*〉|~[^~]*~|〜[^〜]*〜/g,""))||tidy(all);
}
/* 「（2本）」「5個」など、いくつ分の値段か。書いてなければ 0 */
export const unitOf=name=>{const m=/(\d+)\s*(本|個|枚|人前|貫|杯)/.exec(nf(name));return m?+m[1]:0;};
const pairs=s=>new Set(s.length<2?[s]:[...s].slice(1).map((c,i)=>[...s][i]+c));
export function near(a,b){const A=pairs(a),B=pairs(b);let n=0;for(const x of A)if(B.has(x))n++;return 2*n/(A.size+B.size);}
/* 前と後ろの同じ所を除いて、残りに同じ字が1つも無ければ、違う言葉が入っている（男梅ハイボールと、トリスハイボール）。似ていても、人に確かめる */
export function other(a,b){const w=t=>[...t.replace(/鶏/g,"鳥").replace(/(\d)本/g,"$1種").replace(/茶割り$/,"はい").replace(/ねぎ間/,"ねぎま")];let i=0,j=0;const A=w(a),B=w(b),n=Math.min(A.length,B.length);while(i<n&&A[i]===B[i])i++;while(j<n-i&&A[A.length-1-j]===B[B.length-1-j])j++;
  const x=A.slice(i,A.length-j),y=B.slice(i,B.length-j);return a.includes("大吟醸")!==b.includes("大吟醸")||!!x.length&&!!y.length&&!x.some(c=>y.includes(c))&&!/^[なのに]{2}$/.test(x.join("")+y.join(""));}
/* 持ち帰り用の商品（媒体のメニューとは比べない） */
const takeout=r=>/テイクアウト|お持ち帰り|^to(?=[ぁ-んァ-ヶ一-龠])/.test(nf(r.n));
export const linkKey=(kind,name)=>(kind==="lunch"?"l:":"")+keyOf(name);
const yen=v=>{const n=Number(String(v??"").replace(/[^\d.]/g,""));return n>0?Math.round(n):null;};

/* 媒体に載せなくてよい、補助の商品か（載っていなくても知らせない。媒体に載っていれば、値段は比べる） */
export function support(r){
  const c=nf(r.c),n=nf(r.n);
  return /トッピング|サービス|お通し|割増|フリー|チップ|カラオケ|コース|プラン|おすすめ用/.test(c)||/^(追加|おかわり|お代わり|替え?玉|\+|〆|鍋の追加)|お?かわり|お代わり|追加|ハッピーアワー|お通し|年末料金|チャージ|サービス料|おちょこ|口コミ/.test(n)||/追加メニュー|追加用/.test(nf(r.note))||takeout(r)||r.p<=150||!/[^\W\d_]|[ぁ-んァ-ヶ一-龠]/.test(n);
}
const DAY=864e5;
/* 今も出している商品か: お客様の注文画面に出している、または、この30日で売れた（ランチなど、店員だけが打つ商品） */
export const live=(r,now=Date.now())=>r.v!==false||!!r.d&&now-new Date(r.d)<30*DAY;

/* shop = { storeId, media: { tabelog: { at, list }, … } }、register = レジの並び、links = [{ store_id, name_key, pos_name, keep }]
   戻り値: 1品1行 { kind, head, name, id, prices: { 媒体: 円か null }, src: { 媒体: [媒体のどの品か] }, pos, state, guess, apart }
     state: same 同じ／diff 値段が違う／unit 本数などが違うかも／guess 名前を確かめる／none レジに無い（twin: 同じ名前の品があって見分けられない）
            hid レジにはあるが、今は出していない／keep レジに無いが、載せておくと人が決めた
     apart: 媒体どうしで値段が違う */
export function matchShop(shop,register,links,now=Date.now()){
  const by=new Map(),put=(k,r)=>{if(!k)return;const xs=by.get(k)||by.set(k,[]).get(k);if(!xs.includes(r))xs.push(r);};
  for(const r of register||[]){if(takeout(r))continue;put(keyOf(r.n),r);if(r.s)put(keyOf(r.s),r);}
  const lunch=r=>r.k==="lunch";
  const best=(xs,kind,ps)=>[...xs].sort((a,b)=>((lunch(b)===(kind==="lunch"))-(lunch(a)===(kind==="lunch")))||(live(b,now)-live(a,now))||(ps.includes(b.p)-ps.includes(a.p))||b.q-a.q)[0];
  const said=k=>{const own=(links||[]).find(x=>x.name_key===k&&x.store_id===shop.storeId);if(own)return own;
    return (links||[]).find(x=>x.name_key===k&&x.pos_name&&by.has(keyOf(x.pos_name)))||null;}; // ほかの店で決めた結び付きは、その商品がこの店のレジにもあるときだけ使う
  const rows=[],at=new Map();
  for(const [m,x] of Object.entries(shop.media||{}))for(const p of x?.list||[])for(const g of p.rows)for(const i of g.items){
    const k=linkKey(p.kind,i.name),id=p.kind+"|"+k,y=yen(i.price),xs=at.get(id)||at.set(id,[]).get(id);
    let r=xs.find(r=>r.prices[m]===y)||xs.find(r=>r.prices[m]===undefined&&Object.values(r.prices).includes(y))||xs.find(r=>r.prices[m]===undefined);
    if(!r){r={kind:p.kind,head:g.head,name:i.name,id:xs.length?id+"|"+(xs.length+1):id,key:k,prices:{},src:{}};rows.push(r);xs.push(r);}
    r.prices[m]=y;(r.src[m]||(r.src[m]=[])).push({kind:p.kind,menu:p.name,head:g.head,name:i.name,from:i.price});
  }
  const mine=(r,l=said(r.key))=>l?by.get(keyOf(l.pos_name)):by.get(keyOf(r.head+" "+r.name))||by.get(keyOf(r.name)), // 見出しと合わせた名前（「鶏むしゃ鍋」の下の「コクの黒」）が先
    ps_=r=>Object.values(r.prices).filter(Boolean);
  const taken=new Set(rows.flatMap(r=>{const l=said(r.key),xs=l&&!l.pos_name?null:mine(r,l);return xs?.length?[best(xs,r.kind,ps_(r))]:[];})); // もう相手の決まっている商品は、似た名前の候補にしない
  for(const r of rows){
    const ps=ps_(r),k=keyOf(r.name),l=said(r.key);
    r.apart=new Set(ps).size>1;r.pos=null;r.guess=null;
    if(l&&!l.pos_name){r.state=l.keep?"keep":"none";continue;}
    const xs=mine(r,l);
    if(xs?.length)r.pos=best(xs,r.kind,ps);
    else{
      // 近さ = 名前の重なり。値段が同じ・片方の名前がもう片方に丸ごと入る・同じ種類（料理・飲み物・ランチ）なら、近いとみなす
      let top=null;const h=keyOf(r.head);for(const [full,all] of by){const ys=all.filter(y=>!taken.has(y));if(!ys.length)continue;const w=h&&full.startsWith(h)&&full.length>h.length?full.slice(h.length):full,q=near(k,w)>near(k,full)?w:full,pos=best(ys,r.kind,ps),s=near(k,q),same=ps.includes(pos.p),v=s+(same?.2:0)+((k.includes(q)||q.includes(k))&&(same||Math.min(k.length,q.length)>2)?.35:0)+(pos.k===r.kind?.05:-.1);if(v>=.55&&(s>=.3||same)&&(!top||v>top.v))top={s,v,pos,odd:other(k,q)};}
      // 名前が似ていて、どれかの媒体と値段も同じなら、同じ物とみなす
      if(top&&!top.odd&&ps.length&&(ps.every(p=>p===top.pos.p)||top.s>=.6&&ps.includes(top.pos.p)))r.pos=top.pos;else if(top){r.guess=top.pos;r.state="guess";continue;}
    }
    if(!r.pos){r.state="none";continue;}
    if(!live(r.pos,now)){r.state="hid";continue;}
    if(!ps.length||ps.every(p=>p===r.pos.p)){r.state="same";continue;}
    const a=unitOf(r.name)||1,b=unitOf(r.pos.n)||1;
    r.state=a===b||ps.includes(r.pos.p)?"diff":ps.every(p=>p*b===r.pos.p*a)?"same":"unit";
  }
  // 同じ名前の品が2つあって、片方の値段がレジと合うとき（もつ鍋と鶏鍋の「王道の白」など）: もう片方は、レジと見分けられないので「違う」と言わない
  const sure=r=>r.state==="same"||r.state==="diff"&&Object.values(r.prices).includes(r.pos.p);
  for(const r of rows)if(r.state==="diff"&&!sure(r)&&rows.some(x=>x!==r&&x.pos===r.pos&&x.kind===r.kind&&x.key===r.key&&sure(x))){r.state="none";r.pos=null;r.twin=true;}
  for(const r of rows)if(r.state==="diff"&&!sure(r)&&rows.some(x=>x!==r&&x.pos===r.pos&&x.kind===r.kind&&x.key===r.key))r.many=true;
  return rows;
}
/* レジの値段に直せる品か（2026-12-30 社長「レジの値段に合わせる」）。本数が違うかもしれない物・名前が決まっていない物は入れない。
   check = 先に人が見た方がよいわけ（初めは印を付けない） */
export function fixOf(r){
  if(r.state!=="diff")return null;
  const media=Object.keys(r.prices).filter(m=>r.prices[m]&&r.prices[m]!==r.pos.p);if(!media.length)return null;
  const big=media.some(m=>Math.max(r.pos.p,r.prices[m])/Math.min(r.pos.p,r.prices[m])>1.4);
  return {to:r.pos.p,media,check:r.many?"同じ名前の品がほかにもあります。レジのどちらの値段か確かめてください":big?"値段の差が大きいので、同じ物か確かめてください":""};
}
/* 媒体に載っているのに、レジに無い品（または、レジで出すのをやめた品）。消してよいかは人が決めるので、初めは印を付けない */
export const goneOf=r=>r.state==="none"&&!r.twin||r.state==="hid"?{media:Object.keys(r.src),why:r.state==="hid"?`レジの「${r.pos.n}」は、今はお客様の注文画面に出していません`:""}:null;
/* レジにあるのに、媒体に載っていない品。offs = [{ store_id, pos_key }]（載せないと人が決めた物）
   戻り値: [{ id, key, kind, name, to, note, cat, media: { 媒体: { menu, head } か null（入れる見出しを人が選ぶ） } }]。名前を確かめている途中の品（guess）は、載っていないと言わない */
export function missing(shop,register,rows,offs,now=Date.now()){
  const off=new Set((offs||[]).filter(x=>x.store_id===shop.storeId).map(x=>x.pos_key)),out=new Map();
  const sameAs=(a,b)=>keyOf(a.n)===keyOf(b.n)&&(a.k==="lunch")===(b.k==="lunch");
  for(const [m,x] of Object.entries(shop.media||{})){
    if(!x)continue;
    const here=rows.filter(r=>r.src[m]),had=here.flatMap(r=>[r.pos,r.guess]).filter(Boolean),twins=new Set(here.filter(r=>r.twin).map(r=>keyOf(r.name)));
    const spots=headsOf(x),full=new Set(x.list.flatMap(p=>p.rows.flatMap(g=>g.items.map(i=>keyOf(g.head+" "+i.name)))));
    for(const p of register||[]){
      const key=(p.k==="lunch"?"l:":"")+keyOf(p.n);
      if(support(p)||!live(p,now)||off.has(key)||twins.has(keyOf(p.n))||full.has(keyOf(p.n))||had.some(h=>h===p||sameAs(h,p)))continue;
      const n=new Map();for(const r of here)if(r.pos&&r.pos.c===p.c&&r.kind===p.k)for(const s of r.src[m]){const k=JSON.stringify([s.menu,s.head]);n.set(k,(n.get(k)||0)+1);}
      const top=[...n].sort((a,b)=>b[1]-a[1])[0],alike=spots.filter(s=>s.kind===p.k).map(s=>({s,v:near(keyOf(s.head),keyOf(p.c))})).sort((a,b)=>b.v-a.v)[0];
      const spot=top?JSON.parse(top[0]):alike&&alike.v>=.5?[alike.s.menu,alike.s.head]:null;
      const o=out.get(key)||out.set(key,{id:"add|"+key,key,kind:p.k,name:p.n,to:p.p,note:p.note||"",cat:p.c,q:p.q||0,media:{}}).get(key);
      if(!(m in o.media))o.media[m]=spot&&{menu:spot[0],head:spot[1]};
    }
  }
  return [...out.values()];
}
/* 媒体にある見出しの並び（足す品の入れ先） */
export const headsOf=x=>(x?.list||[]).flatMap(p=>p.rows.filter(g=>g.items.length).map(g=>({kind:p.kind,menu:p.name,head:g.head})));
/* 媒体ごとの長さの決まり。説明が長すぎるときは、入る所までの文（「。」まで）にする */
export const LIMIT={tabelog:{head:40,name:50,note:1000},retty:{head:20,name:130,note:200},google:{head:140,name:140,note:1000}};
/* 新しい見出しを作るときの、入れ先のメニュー（無ければ null。Retty はメニューに名前が無いので、空の文字が正しい）。食べログと Retty は、その分類（料理・飲み物）のメニューがもうあるときだけ。Google は、空でも作れる */
export const newMenu=(x,media,kind)=>{const hs=headsOf(x).filter(h=>h.kind===kind);return hs.length?hs[hs.length-1].menu:media==="google"?KIND[kind]:null;};
export const tidy=s=>String(s??"").replace(/\r\n?/g,"\n").replace(/[\u0000-\u0009\u000b-\u001f]/g," ").trim();
export function noteFor(note,media){const t=tidy(note),n=LIMIT[media].note;return t.length<=n?t:t.slice(0,t.lastIndexOf("。",n-1)+1).trim();}
/* 画面で選んだ品を、媒体1つ分の頼みにする（受け口と画面が同じ決まりを使う）
   pick = { price: [行], gone: [行], add: [{ m: missing の1つ, name: 入れる名前, spot: { 媒体: { menu, head, isNew } } }] } */
export function opsOf(pick,media){
  const seen=new Set(),once=x=>{const k=JSON.stringify([x.op,x.kind,x.menu,x.head,x.name,x.from]);return !seen.has(k)&&seen.add(k);};
  return [...(pick.price||[]).flatMap(r=>{const f=fixOf(r);return f&&f.media.includes(media)?r.src[media].map(s=>({...s,to:String(f.to)})):[];}),
    ...(pick.gone||[]).flatMap(r=>goneOf(r)?(r.src[media]||[]).map(s=>({op:"del",...s})):[]),
    ...(pick.add||[]).flatMap(a=>media in a.m.media&&a.spot?.[media]?[{op:"add",kind:a.m.kind,menu:a.spot[media].menu,head:a.spot[media].head,name:a.name,to:String(a.m.to),note:noteFor(a.m.note,media),...(a.spot[media].isNew?{newHead:true}:{})}]:[])].filter(once);
}
/* 1つの分類（料理・飲み物・ランチ）の半分より多い品を1度に消すことになるときは、その分類を返す（間違いを防ぐため、お店のパソコンも同じ決まりで止める） */
export function tooMany(ops,x){
  for(const p of x?.list||[]){const all=p.rows.reduce((n,g)=>n+g.items.length,0),dead=ops.filter(o=>o.op==="del"&&o.kind===p.kind&&o.menu===p.name).reduce((n,o)=>n+p.rows.filter(g=>g.head===o.head).reduce((k,g)=>k+g.items.filter(i=>i.name===o.name&&i.price===o.from).length,0),0);if(dead*2>all)return KIND[p.kind];}
  return null;
}
/* レジで変わった商品のうち、媒体をまだ直していない物が分かる一覧（2026-12-31 社長「レジの金額が変わったら画面に出て、変わった商品を一括で編集」）
   changes = [{ store_id, item_id, what: price/new/stop, name, kind, was, now, found_at }]。何回か変わった商品は、初めと今だけを見る（元に戻っていれば出さない）
   戻り値（新しい順）: [{ id, what, name, kind, was, now, at, rows: 直す行, miss: 足す品（新しい商品だけ）か null, ask: 同じ物か人が確かめる行, sure: まとめて直してよい行 }] */
export function changedOf(shop,changes,rows,miss){
  const by=new Map(),out=new Map();for(const c of [...(changes||[])].filter(c=>c.store_id===shop.storeId).sort((a,b)=>a.found_at===b.found_at?0:a.found_at<b.found_at?-1:1))(by.get(c.item_id)||by.set(c.item_id,[]).get(c.item_id)).push(c);
  for(const [id,xs] of by){
    const ps=xs.filter(c=>c.what==="price"),there=xs.filter(c=>c.what!=="price"),first=there[0],last=there[there.length-1],c=xs[xs.length-1],k=keyOf(c.name),is=p=>!!p&&(p.i===id||keyOf(p.n)===k&&p.p===now);
    const what=last?.what==="stop"?first.what==="stop"?"stop":null:first?.what==="new"?"new":ps.length&&ps[0].was!==ps[ps.length-1].now?"price":null;if(!what)continue;
    const was=what==="new"?null:ps[0]?.was??last?.was??null,now=what==="stop"?null:ps[ps.length-1]?.now??last?.now??null;
    const hit=what==="stop"?rows.filter(r=>goneOf(r)&&(r.pos?r.pos.i===id:keyOf(r.name)===k)):rows.filter(r=>fixOf(r)&&is(r.pos)),add=what!=="new"?null:(miss||[]).find(m=>m.key===linkKey(c.kind,c.name))||null;
    const o={id,what,name:c.name,kind:c.kind,was,now,at:c.found_at,rows:hit,miss:add,ask:what==="stop"?[]:rows.filter(r=>r.state==="guess"&&is(r.guess)||r.state==="unit"&&is(r.pos)),
      sure:what==="stop"?[]:hit.filter(r=>!r.many&&(!fixOf(r).check||fixOf(r).media.every(m=>r.prices[m]===was)))}; // 媒体が前の値段のままなら、差が大きくても同じ物
    out.set([what,linkKey(c.kind,c.name),was,now].join("|"),o);
  }
  return [...out.values()].sort((a,b)=>a.at===b.at?["price","new","stop"].indexOf(a.what)-["price","new","stop"].indexOf(b.what):a.at<b.at?1:-1);
}
export const todoOf=c=>c.rows.length>0||!!c.miss||c.ask.length>0;
export const isDiff=r=>r.state==="diff"||r.state==="unit"||r.apart&&r.state!=="none"&&r.state!=="hid"&&r.state!=="keep";
export const countOf=(rows,miss=[])=>({diff:rows.filter(isDiff).length,miss:miss.length,gone:rows.filter(goneOf).length,ask:rows.filter(r=>r.state==="guess").length,all:rows.length});
