import { checkStoreMonth, buildText } from './calc.ts';
const eq=(a,b,m)=>{ if(JSON.stringify(a)!==JSON.stringify(b)){ console.log('NG',m,JSON.stringify(a),JSON.stringify(b)); process.exitCode=1 } else console.log('ok',m) };
// 例: 1日の小銭残高100円、2日の売上10,200・3日の売上30,000、3日に40,000入金→残高300（当日分型）
let r=checkStoreMonth(100,[{date:'2026-12-02',cash:10200,dep:0,vr:0},{date:'2026-12-03',cash:30000,dep:40000,vr:0}]);
eq([r[0].mismatch,r[1].expected,r[1].mismatch,r[1].cumAfter],[false,40000,false,300],'社長の例（当日分）');
// 鶏武者 新横浜の実例（前日分型）: 残高883+前日売上101,359=102,242→102,000入金→242
r=checkStoreMonth(102242,[{date:'2026-12-11',cash:0,dep:102000,vr:0}]); eq([r[0].mismatch,r[0].cumAfter],[false,242],'鶏武者新横浜 12/11');
// 新橋 12/3: 繰越26,001＋売上44,854→70,000が正。77,000入金は7,000多い
r=checkStoreMonth(26001,[{date:'2026-12-03',cash:44854,dep:77000,vr:0}]); eq([r[0].expected,r[0].gap,r[0].mismatch,r[0].cumAfter],[70000,7000,true,-6145],'新橋 12/3 過剰');
// 入金しない日は通知しない
r=checkStoreMonth(979,[{date:'2026-12-02',cash:25022,dep:0,vr:0}]); eq(r[0].mismatch,false,'入金なしの日');
// レジ金差異(-502)を入れると期待額が下がる
r=checkStoreMonth(-6146-502+0,[{date:'2026-12-10',cash:33275,dep:26000,vr:0}]); eq([r[0].expected,r[0].mismatch],[26000,false],'過剰残高が引かれる');
// 当日分・前日分のどちらでもOK／どちらにも合わないと要確認
r=checkStoreMonth(0,[{date:'2026-12-10',cash:104545,dep:104000,vr:0}]); eq(r[0].mismatch,false,'当日分でOK');
r=checkStoreMonth(883+101359-101359,[{date:'2026-12-11',cash:50000,dep:103000,vr:0}]); eq(r[0].mismatch,true,'どちらにも合わない');
console.log(buildText('2026-12-03',[{store:'鳥一代 新橋',r:checkStoreMonth(26001,[{date:'2026-12-03',cash:44854,dep:77000,vr:0}],0)[0]}]));
// --- 2026-12-17 まとめ入金・保留 ---
import { applyBundledDeposits } from './calc.ts';
{ // 前日入金0で不足16,000→当日+16,000は、まとめ入金として外れる（実例の形）
  const days=[{date:'2026-12-14',cash:28800,dep:0,vr:0},{date:'2026-12-15',cash:103000,dep:164000,vr:0}];
  const res=checkStoreMonth(16500,days);
  const out=applyBundledDeposits(res,days);
  eq([res[1].mismatch,out[1].mismatch,out[1].bundled===true],[true,false,true],'まとめ入金は外れる(前日0入金)');
}
{ // 毎日同額ずれる(前日が入金あり)は外れない
  const days=[{date:'2026-12-03',cash:44854,dep:77000,vr:0},{date:'2026-12-04',cash:58308,dep:59000,vr:0}];
  const res=checkStoreMonth(26001,days); const out=applyBundledDeposits(res,days);
  eq(out.map(x=>x.mismatch),res.map(x=>x.mismatch),'連続ずれは隠さない');
}
{ const a=[{store:'A店',r:checkStoreMonth(26001,[{date:'2026-12-03',cash:44854,dep:77000,vr:0}])[0]}];
  eq(buildText('2026-12-03',a,[{store:'B店',reason:'PayPay取込待ち'}]).includes('確認できなかった店（1店）：B店（PayPay取込待ち）'),true,'保留を文末に出す');
  eq(buildText('2026-12-03',[],[{store:'B店',reason:'口座の登録が見つからない'}]).startsWith('【入金チェック】12/3 分 1店は確認できませんでした'),true,'要確認0でも保留だけ出す'); }
