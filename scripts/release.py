"""Export the committed source, Windows installer and portable ZIP."""
from hashlib import sha256
from pathlib import Path
import json
import re
import subprocess
import zipfile
from markdown_it import MarkdownIt

root = Path(__file__).resolve().parents[1]
dist = root / 'dist'
out = dist / 'releases'
out.mkdir(exist_ok=True)
version = json.loads((root / 'package.json').read_text('utf-8'))['version']
prefix = f'PaperStudio-{version}'
src = out / (prefix + '-source.zip')
win = out / (prefix + '-windows-x64.zip')
setup = out / 'PaperStudio-Setup-x64.exe'


def git(*args):
    return subprocess.check_output(['git', *args], cwd=root)


if git('status', '--porcelain').strip():
    raise SystemExit('Commit the release tree before exporting.')
subprocess.run(['makensis.exe', '/INPUTCHARSET', 'UTF8', '/V2', '/DVERSION=' + version,
                'scripts/installer.nsi'], cwd=root, check=True)
git('archive', '--format=zip', '--prefix=' + prefix + '/', '-o', str(src), 'HEAD')
readme = (root / 'README.md').read_text('utf-8')
guide = MarkdownIt('commonmark', {'html': True}).enable('table').render(
    '\n'.join(line for line in readme.splitlines() if 'docs/media/windows-setup.svg' not in line))
guide = re.sub(r'<h2>([^<]+)</h2>', lambda m: '<h2 id="' + m[1] + '">' + m[1] + '</h2>', guide)
guide = """<!doctype html><html lang="zh-CN"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>PaperStudio · 中文使用指南</title>
<style>
body{max-width:1000px;margin:40px auto;padding:0 24px 60px;color:#222733;
font:17px/1.8 system-ui,"Microsoft YaHei",sans-serif}h1{font-size:40px;letter-spacing:-1px}
a{color:#0563c7}img{display:block;max-width:100%;height:auto;margin:16px auto;border-radius:12px;
box-shadow:0 3px 20px #163d6a20}h2{margin-top:2em;border-bottom:1px solid #d4dcec}
table{border-collapse:collapse}th,td{border:1px solid #d4dcec;text-align:left;padding:10px}
code,pre,blockquote,th{background:#f1f6fa}pre,blockquote{margin:14px 0;padding:16px;overflow:auto}
blockquote{border-left:4px solid #126bd2}code{overflow-wrap:anywhere}
</style><body>""" + guide + '</body></html>'
with zipfile.ZipFile(src) as source, zipfile.ZipFile(win, 'w', zipfile.ZIP_DEFLATED, compresslevel=7) as bundle:
    for name in ('PaperStudio.exe', 'runtime/node.exe', 'runtime/LICENSE'):
        bundle.write(dist / name, 'PaperStudio/' + name)
    for entry in source.infolist():
        name = entry.filename.removeprefix(prefix + '/')
        if not entry.is_dir() and (name.startswith(('docs/', 'examples/showcase/')) or name in
                                  ['README.md', 'API.md', 'SECURITY.md', 'LICENSE', 'NOTICE', 'THIRD_PARTY_NOTICES.md']):
            bundle.writestr('PaperStudio/' + name, source.read(entry))
    bundle.writestr('PaperStudio/使用指南.html', guide.encode('utf-8'))
(out / 'SHA256SUMS.txt').write_text(''.join(
    f'{sha256(archive.read_bytes()).hexdigest()}  {archive.name}\n' for archive in (setup, src, win)), 'ascii')
print(setup, src, win, sep='\n')
