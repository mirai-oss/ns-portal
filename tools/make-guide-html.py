#!/usr/bin/env python3
"""社長向けの手順書（Markdown）を、1枚の自己完結HTMLに変換する（担当F 2026-12-14）。
使い方: python3 tools/make-guide-html.py 手順書.md 手順書.html
  - JavaScript不要の静的HTML（添付ファイルでも表示できる）。見出し=# / ## ・番号付き手順・箇条書き・```コード枠```・**太字**・`コード`・https://リンク 対応。
  - 押すリンクは大きなボタンにする: 1行で「[ボタン] 文字 | https://…」（手順は1ステップ1ボタンまで）。
  - 社長向けのルールは CLAUDE.md の「社長に手順を出すとき」を参照。
"""
import re,html,sys
src=open(sys.argv[1],encoding='utf-8').read().split('\n')
def inline(t):
    t=html.escape(t)
    t=re.sub(r'\*\*(.+?)\*\*',r'<strong>\1</strong>',t)
    t=re.sub(r'`([^`]+)`',r'<code>\1</code>',t)
    t=re.sub(r'(https://[^\s<）)、」]+)',r'<a href="\1" target="_blank" rel="noopener">\1</a>',t)
    return t
out=[];i=0;stack=[]
while i<len(src):
    l=src[i]
    if l.startswith('```'):
        i+=1; buf=[]
        while not src[i].startswith('```'): buf.append(src[i]); i+=1
        i+=1
        out.append('<pre><code>%s</code></pre>'%html.escape('\n'.join(buf)))
        continue
    m=re.match(r'^(\s*)(\d+\.|-)\s+(.*)',l)
    if m:
        ind=len(m.group(1)); tag='ol' if m.group(2)[0].isdigit() else 'ul'
        while stack and stack[-1][1]>ind: out.append('</li></%s>'%stack.pop()[0])
        if stack and stack[-1][1]==ind: out.append('</li><li>'+inline(m.group(3)))
        else:
            start=''
            if tag=='ol' and ind==0: start=' start="%s"'%m.group(2)[:-1]
            out.append('<%s%s><li>'%(tag,start)+inline(m.group(3))); stack.append((tag,ind))
        i+=1; continue
    if l.strip()=='' : i+=1; continue
    mb=re.match(r'^\[ボタン\]\s*(.+?)\s*\|\s*(https://\S+)\s*$',l)
    if mb:  # 押すリンクを大きなボタンにする（1行: [ボタン] 文字 | URL）
        while stack: out.append('</li></%s>'%stack.pop()[0])
        out.append('<p class="bigbtn"><a href="%s" target="_blank" rel="noopener">%s</a></p>'%(html.escape(mb.group(2)),html.escape(mb.group(1))))
        i+=1; continue
    if stack and not l.startswith(' '):
        while stack: out.append('</li></%s>'%stack.pop()[0])
    if l.startswith('# '): out.append('<h1>%s</h1>'%inline(l[2:]))
    elif l.startswith('## '): out.append('<h2>%s</h2>'%inline(l[3:]))
    else: out.append('<p>%s</p>'%inline(l))
    i+=1
while stack: out.append('</li></%s>'%stack.pop()[0])
page="""<!DOCTYPE html><html lang="ja"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>"""+html.escape(next((l[2:].strip() for l in src if l.startswith("# ")),"手順書"))+"""</title>
<style>body{font-family:-apple-system,"Hiragino Sans",sans-serif;max-width:820px;margin:24px auto;padding:0 16px;line-height:1.8;color:#222}
h1{font-size:22px;border-bottom:3px solid #1a73e8;padding-bottom:8px}h2{font-size:18px;margin-top:32px;background:#e8f0fe;padding:8px 12px;border-radius:6px}
code{background:#f1f3f4;padding:1px 6px;border-radius:4px;font-size:90%;word-break:break-all}pre{background:#202124;color:#fff;padding:12px 14px;border-radius:8px;overflow-x:auto}pre code{background:none;color:#fff;padding:0}
a{color:#1a73e8;word-break:break-all}li{margin:4px 0}strong{color:#c5221f}.bigbtn{margin:16px 0}.bigbtn a{display:block;text-align:center;background:#1a73e8;color:#fff;font-size:20px;font-weight:bold;padding:18px 12px;border-radius:12px;text-decoration:none}</style></head><body>
"""+'\n'.join(out)+"</body></html>"
open(sys.argv[2],'w',encoding='utf-8').write(page)
