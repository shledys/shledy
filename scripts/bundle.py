"""Build locally after a clean install and native build. No network access."""
import os, hashlib, json, shutil, zipfile, stat
from pathlib import Path
from compact import compact
root=Path(__file__).resolve().parents[1]
os.chdir(root)
lock=json.loads(Path('package-lock.json').read_text())['packages']
out=Path('release')
out.mkdir(exist_ok=True)
version=json.loads(Path("package.json").read_text())["version"]
archive=out/f"shledy-{version}-win-x64.zip"
node=Path(shutil.which('node'))
assert hashlib.sha256(node.read_bytes()).hexdigest()=='48d1892809ac34d21aed7b21b3fbf6d6a4273b34a6637215e02f2d8fcefcB38e'.lower(),'Use official Node 24.24.0 Windows x64'
runtime=[]
files={}
def include(f,name=None):
 name=name or f.as_posix()
 assert f.is_file() and not f.is_symlink() and not (f.stat().st_file_attributes & stat.FILE_ATTRIBUTE_REPARSE_POINT),f
 assert not any(c in name.split('/') for c in ('.env','.git','.npmrc','.aws')) and not name.endswith(('.key','.pem','.pfx')),name
 files[name]=f
include(node,'node.exe')
for f in Path('site').iterdir():
 if f.suffix in ('.html','.js','.css','.svg'):include(f)
for name in ['docs/BUILD.md','README.md','SECURITY.md','LICENSE','THIRD_PARTY_NOTICES.md','package.json','scripts/shledy.mjs','dist/broker-pin.mjs','native/windows/build/arena/arena.exe','native/intelligence-r03/target/release/shledy_intelligence_r03.node','native/intelligence-r04/target/release/shledy-intelligence-r04.exe']:
 include(Path(name))
for base in ['pi','product','dist/src','tournament','arena','licenses']:
 for f in Path(base).rglob('*'):
  if f.is_file() and (base=='licenses' or f.suffix in ('.js','.mjs','.json','.svg')) and '.test.' not in f.name: include(f)
for key,m in lock.items():
 if not key or m.get('dev'): continue
 d=Path(key)
 if not d.is_dir():
  assert m.get('optional'),key
  continue
 pkg=json.loads((d/'package.json').read_text(encoding='utf8'))
 assert pkg['version']==m['version'],key
 runtime.append([key,m['version'],m['license'],m['integrity']])
 for f in d.rglob('*'):
  if not f.is_file() or 'node_modules' in f.relative_to(d).parts:continue
  if 'prebuilds' in f.parts and 'prebuild-Windows-X64' not in f.parts and key.startswith('node_modules/@ast-grep/lang-'):continue
  if f.name.endswith(('.d.ts','.d.mts','.d.cts','.map')) or 'dist-types' in f.parts:continue
  include(f)
assert any('minimatch' in x[0] and x[1]=='11.0.25' for x in runtime)
assert len(files)==len(set(k.casefold() for k in files))
def entry(z,name,data):
 z.writestr(zipfile.ZipInfo(name),data,compress_type=zipfile.ZIP_DEFLATED,compresslevel=4)
with zipfile.ZipFile(archive,'w') as z:
 for name,f in sorted(files.items()):
  entry(z,name,f.read_bytes())
 entry(z,'runtime.json',json.dumps(runtime,indent=2))
digest=hashlib.sha256(archive.read_bytes()).hexdigest()
xz,xz_digest=compact(archive)
(out/'SHA256SUMS.txt').write_text(f'{digest}  {archive.name}\n{xz_digest}  {xz.name}\n')
(out/'install.ps1').write_text(Path('scripts/install.ps1.in').read_text().replace('@HASH@',digest).replace('@XZ_HASH@',xz_digest),encoding='ascii')
print(len(runtime),len(files),archive.stat().st_size,digest)
