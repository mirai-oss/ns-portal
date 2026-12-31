/* Google のメニュー（FoodMenus）と、メニューの画面の形を行き来する（2026-12-31 社長「Googleのメニューも、レジを正本として登録」）。受け口（shop-api/google.ts）と試験が使う。
   Google のメニューは、丸ごと1回で置き換わる。だから、今ある物を読み、頼まれた品だけを変えて、写真・ほかの言葉・アレルギーなどはそのまま送り返す。
   決まり: 名前と値段が必ず要る。見出しには品が1つ以上要る。名前140字・説明1000字まで */
import { KIND } from "./menu-match.js";
const labels=x=>Array.isArray(x?.labels)?x.labels:[];
const ja=x=>labels(x).find(l=>/^ja/i.test(l?.languageCode||""))||labels(x)[0]||{};
const nameOf=x=>String(ja(x).displayName??"").trim();
const priceOf=i=>{const p=i?.attributes?.price;return p&&(!p.currencyCode||p.currencyCode==="JPY")&&Number(p.units)>0?String(Math.round(Number(p.units)+(Number(p.nanos)||0)/1e9)):"";};
const guess=t=>/ランチ|lunch|昼/i.test(t)?"lunch":/ドリンク|飲み?物|飲料|お酒|(日本|地|梅|果実|紹興)酒|ビール|サワー|酎ハイ|チューハイ|ハイボール|ワイン|焼酎|カクテル|ウイスキー|ウィスキー|お茶$|茶割|drink|beverage/i.test(t)?"drink":/料理|フード|food/i.test(t)?"food":"";
export const kindOf=(menu,head)=>guess(menu)||guess(head)||"food";
/* 画面の形: [{ kind, name, updated, rows: [{ head, note, items: [{ name, price, note, mark, photo }] }] }]。1つのメニューに料理と飲み物が混ざっていれば、分けて並べる */
export function toList(food){
  const out=[];
  for(const m of food?.menus||[]){const by={},name=nameOf(m);
    for(const s of m.sections||[]){const head=nameOf(s),k=kindOf(name,head);if(!by[k])out.push(by[k]={kind:k,name,updated:"",rows:[]});
      by[k].rows.push({head,note:String(ja(s).description??""),items:(s.items||[]).map(i=>({name:nameOf(i),price:priceOf(i),note:String(ja(i).description??""),mark:"",photo:!!i.attributes?.mediaKeys?.length}))});}}
  return out;
}
const label=(name,note)=>[{displayName:name,...(note?{description:note}:{}),languageCode:"ja"}],yen=n=>({currencyCode:"JPY",units:String(n)});
/* ops（menu-match.js の opsOf）を当てる。moved = 見ていた物と違っていて、当てられなかった品（1つでもあれば、何も送らない） */
export function applyMenu(food,ops){
  const menus=structuredClone(food?.menus||[]),moved=[];
  const heads=o=>menus.filter(m=>nameOf(m)===o.menu).flatMap(m=>(m.sections||[]).filter(s=>nameOf(s)===o.head&&kindOf(o.menu,o.head)===o.kind));
  for(const o of ops.filter(o=>o.op!=="add")){
    let n=0;
    for(const s of heads(o)){const hit=i=>nameOf(i)===o.name&&priceOf(i)===o.from,xs=(s.items||[]).filter(hit);n+=xs.length;
      if(o.op==="del")s.items=s.items.filter(i=>!hit(i));else for(const i of xs)i.attributes={...i.attributes,price:yen(o.to)};}
    if(!n)moved.push(o.name);
  }
  for(const o of ops.filter(o=>o.op==="add")){
    let s=heads(o)[0];
    if(!s){if(!o.newHead){moved.push(o.head||o.name);continue;}let m=menus.find(m=>nameOf(m)===o.menu);if(!m)menus.push(m={labels:label(o.menu),sections:[]});(m.sections=m.sections||[]).push(s={labels:label(o.head),items:[]});}
    if((s.items||[]).some(i=>nameOf(i)===o.name)){moved.push(o.name);continue;}
    (s.items=s.items||[]).push({labels:label(o.name,o.note),attributes:{price:yen(o.to)}});
  }
  for(const m of menus)m.sections=(m.sections||[]).filter(s=>s.items?.length);
  return {menus:menus.filter(m=>m.sections.length),moved};
}
/* 入れたあとに読み直して、思ったとおりか。違う品の名前を返す */
export function diffOf(want,now){
  const flat=x=>toList(x).flatMap(p=>p.rows.flatMap(g=>g.items.map(i=>[JSON.stringify([p.kind,p.name,g.head,i.name,i.price]),i.name]))),a=flat(want),b=flat(now),has=(xs,k)=>xs.some(x=>x[0]===k);
  return [...new Set([...a.filter(x=>!has(b,x[0])),...b.filter(x=>!has(a,x[0]))].map(x=>x[1]))];
}
/* 新しい見出しを作れる所。Google は、メニューが空でも作れる */
export const menuFor=kind=>KIND[kind];
