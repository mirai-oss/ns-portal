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
