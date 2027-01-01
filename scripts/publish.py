"""Windows maintainer entrypoint. Run release.cmd from a reviewed, clean main."""
import argparse, hashlib, html, json, os, re, shutil, subprocess, sys, tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
LOCAL = Path(os.environ['LOCALAPPDATA'])
GH = shutil.which('gh') or str(ROOT/'dist/gh-cli/bin/gh.exe')
REPO = 'shledys/shledy'
HOST = None
KEY = LOCAL/'ShledyRelease/alpha-signing.dpapi'
ENV = os.environ.copy()
# PowerShell 7 module paths break Windows PowerShell 5.1 when inherited via Python.
ENV.pop('PSMODULEPATH',None)
DEV = LOCAL/'shledy-dev'
if (DEV/'cargo/bin/cargo.exe').exists():
    ENV.update(CARGO_HOME=str(DEV/'cargo'), RUSTUP_HOME=str(DEV/'rustup'))
ENV.update(RUSTUP_TOOLCHAIN='stable-x86_64-pc-windows-gnu', SHLEDY_NO_UPDATE='1',
           GH_PROMPT_DISABLED='1', GIT_TERMINAL_PROMPT='0')
ENV['PATH'] = os.pathsep.join([str(LOCAL/'Programs/ShledyCode/runtime'),str(DEV/'cargo/bin'),ENV['PATH']])
os.environ['PATH'] = ENV['PATH']
PS = ['powershell.exe','-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass']
FILES = ['package.json','package-lock.json','pi/package.json','pi/doctor.mjs',
         'pi/integration/extensions.mjs','pi/ui-format.mjs','product/terminal/src/constants.mjs',
         'scripts/install.ps1.in','site/index.html','site/app.js']
SITE = ['index.html','docs.html','guides.js','app.js','style.css','shledy.svg']

def require(ok, message):
    if not ok: raise RuntimeError(message)

def run(*args, capture=False, data=None):
    p = subprocess.run(args, env=ENV, input=data, stdout=subprocess.PIPE if capture else None, check=True)
    if capture: return p.stdout.decode('utf8').strip()

def git(*args):
    return run('git',*args,capture=True)

def gh(*args):
    return run(GH,'release',*args,'--repo',REPO,capture=True)

def digest(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()

def replace(path, a, b, count=-1):
    p = Path(path)
    raw = p.read_bytes()
    require(a.encode() in raw,'Missing release marker in '+str(path))
    p.write_bytes(raw.replace(a.encode(), b.encode(),count))

def bump(old, v, note):
    for f in FILES: replace(f,old,v)
    f='site/guides.js'
    require(Path(f).read_text(encoding='utf8').splitlines()[3].count(old)==2,'Check install guide')
    replace(f,old,v,2)
    replace(f,'Download Alpha '+old.split('.')[-1],'Download Alpha '+v.split('.')[-1])
    heading='<h2>'+old+'</h2>'
    text=html.escape(note).replace('\\','&#92;')
    replace(f,heading,f'<h2>{v}</h2><p>{text} <a href="https://github.com/{REPO}/releases/tag/v{v}">GitHub release ↗</a></p>'+heading,1)
    replace('CHANGELOG.md','## v'+old,f'## v{v}\n\n{note}\n\n## v{old}',1)
    run('node','--check',f)

def build(dry):
    print('Clean build and offline agent checks',flush=True)
    # Only the isolated rehearsal uses an ephemeral key, never the publisher key.
    run(sys.executable,'-B','scripts/test-publish.py')
    if dry:
        k=json.loads(run('node','-e',"""const {publicKey:p,privateKey:s}=require('crypto').generateKeyPairSync('ed25519');
console.log(JSON.stringify([p.export({format:'der',type:'spki'}).toString('base64'),s.export({format:'der',type:'pkcs8'}).toString('base64')]))""",capture=True))
        f='pi/integration/channel.mjs'
        replace(f,re.search("const key=Buffer.from\\('([^']+)'",Path(f).read_text(encoding='utf8'))[1],k[0])
    npm=Path(shutil.which('npm.cmd')).parent/'node_modules/npm/bin/npm-cli.js'
    require(npm.is_file(),'npm-cli.js missing')
    run('node',npm,'ci','--ignore-scripts','--no-fund','--no-audit','--prefer-offline')
    run('node',npm,'run','build')
    run('node',npm,'test')
    run(sys.executable,'-B','scripts/bundle.py')
    if dry:
        run('node','scripts/sign-channel.mjs',data=k[1].encode())
    else:
        run(*PS,'-Command',"""$ErrorActionPreference='Stop'
$s=Get-Content "$env:LOCALAPPDATA/ShledyRelease/alpha-signing.dpapi" | ConvertTo-SecureString
$p=[Runtime.InteropServices.Marshal]::SecureStringToBSTR($s)
try{[Runtime.InteropServices.Marshal]::PtrToStringBSTR($p) | node scripts/sign-channel.mjs;exit $LASTEXITCODE}
finally{[Runtime.InteropServices.Marshal]::ZeroFreeBSTR($p)}""")
    run('node','scripts/update-check.mjs','--full')
    for flags in [[],['-ForceZip']]:
        run(*PS,'-File','scripts/test-install.ps1',*flags)

def prepare(old,v,note,dry):
    with tempfile.TemporaryDirectory(prefix='sh-rel-') as tmp:
        # Never package untracked files, stale build products or local credentials.
        run('git','checkout-index','--all','--prefix='+Path(tmp).as_posix()+'/')
        os.chdir(tmp)
        try:
            bump(old,v,note)
            build(dry)
            if not dry:
                out=ROOT/'dist/publish'/v
                out.mkdir(parents=True,exist_ok=True)
                shutil.copytree('release',out,dirs_exist_ok=True)
        finally:
            os.chdir(ROOT)


def live():
    raw = run('curl.exe','-fsS','--max-time','25','https://shledy.com/releases/alpha.json',capture=True)
    v = run('node','--input-type=module','-e',
            "import {decode} from './pi/integration/channel.mjs';import {readFileSync} from 'node:fs';console.log(decode(readFileSync(0)).version)",
            data=raw.encode(),capture=True)
    return v,hashlib.sha256(raw.encode()).hexdigest()

def ssh(cmd, data=None):
    return run('ssh','-o','BatchMode=yes',HOST,cmd,data=data,capture=True)

def upload(tag,sha,assets,note):
    def view():
        return json.loads(gh('view',tag,'--json','assets,isDraft,isPrerelease,targetCommitish'))
    tags=json.loads(gh('list','--limit','100','--json','tagName'))
    if not any(t['tagName']==tag for t in tags):
        gh('create',tag,'--draft','--prerelease','--target',sha,'--title','Shledy '+tag[1:],
           '--notes',note+'\n\n[Install or update](https://shledy.com/docs/install) · [Changelog](https://shledy.com/docs/release)')
    r=view()
    require(r['targetCommitish']==sha and r['isPrerelease'],'Unexpected GitHub release target')
    expected={f.name:'sha256:'+digest(f) for f in assets}
    present={a['name']:a['digest'] for a in r['assets'] if a['state']=='uploaded'}
    missing=[f for f in assets if present.get(f.name)!=expected[f.name]]
    if missing:
        require(r['isDraft'],'Refusing to replace published assets')
        gh('upload',tag,'--clobber',*missing)
    r=view()
    require(len(r['assets'])==len(expected) and
            {a['name']:a['digest'] for a in r['assets'] if a['state']=='uploaded'}==expected,
            'GitHub asset verification failed')
    return r['isDraft']

def publish(v,sha,note,previous):
    out=ROOT/'dist/publish'/v
    tag='v'+v
    names=['install.ps1','alpha.json','SHA256SUMS.txt']+[f'shledy-{v}-win-x64.'+e for e in ['zip','tar.xz']]
    assets=[out/n for n in names]
    files=assets+[ROOT/'site'/n for n in SITE]
    require(git('status','--porcelain')=='' and git('rev-parse','HEAD')==sha,'Source changed')
    require(json.loads((out/'state.json').read_text())==dict(sha=sha,previous=previous,files={f.name:digest(f) for f in files}),
            'Artifacts do not match the tested snapshot')
    run('git','push','origin','HEAD:main')
    draft=upload(tag,sha,assets,note)
    stage=ssh('mktemp -d /tmp/shledy-XXXXXXXXXXXX')
    require(re.fullmatch('/tmp/shledy-[a-zA-Z0-9]{12}',stage),'Invalid staging directory')
    checks=out/'checks'
    checks.write_bytes(''.join(digest(f)+'  '+f.name+'\n' for f in files).encode())
    run('scp','-o','BatchMode=yes',*files,checks,HOST+':'+stage+'/')
    ssh(f'cd {stage} && sha256sum -c checks && sha256sum -c SHA256SUMS.txt')
    if draft: gh('edit',tag,'--draft=false','--prerelease')
    require(git('ls-remote','origin','refs/tags/'+tag).split()[0]==sha,'Unexpected release tag')
    script=Path('scripts/activate-release.sh').read_text(encoding='utf8').encode()
    print(ssh(f'sudo -n bash -s -- {stage} {v} {previous} {digest(checks)}',script))
    ssh('cd '+stage+' && unlink checks && '+' && '.join('unlink '+f.name for f in files)+' && rmdir '+stage)
    verify_live(v,out)

def verify_live(v,out):
    require(live()==(v,digest(out/'alpha.json')),'Public manifest mismatch')
    for url,path in [('install.ps1',out/'install.ps1'),('releases/SHA256SUMS.txt',out/'SHA256SUMS.txt'),
                     ('',Path('site/index.html')),('guides.js',Path('site/guides.js'))]:
        run('curl.exe','--max-time','30','-fsS','https://shledy.com/'+url,'-o',out/'verify.tmp')
        require(digest(out/'verify.tmp')==digest(path),'Public file mismatch: '+url)
    print('LIVE https://github.com/'+REPO+'/releases/tag/v'+v)

def main():
    global HOST
    os.chdir(ROOT)
    parser=argparse.ArgumentParser()
    group=parser.add_mutually_exclusive_group()
    group.add_argument('--dry-run',action='store_true')
    group.add_argument('--resume',action='store_true')
    parser.add_argument('--notes',help='One-line English release summary')
    args=parser.parse_args()
    require(git('branch','--show-current')=='main' and not git('status','--porcelain'),'Commit reviewed changes on main first')
    current=json.loads(Path('package.json').read_text())['version']
    require(re.fullmatch(r'0\.1\.0-alpha\.[1-9][0-9]{0,4}',current),'Unexpected release line')
    nxt=current.rsplit('.',1)[0]+'.'+str(int(current.split('.')[-1])+1)
    sha=git('rev-parse','HEAD')
    note=args.notes or 'Maintenance release. See the linked GitHub release for the source and verified downloads.'
    require(len(note)<=300 and not re.search(r'[\x00-\x1f]',note),'Use one short line of release notes')
    require(run('node','-v',capture=True)=='v24.24.0','Install the pinned Node 24.24.0 runtime')
    if args.dry_run:
        print('Rehearsal only:',nxt,flush=True)
        prepare(current,nxt,note,True)
        print('PASS rehearsal. No publication or production signature.')
        return
    HOST=os.getenv('SHLEDY_DEPLOY_HOST') or git('config','--get','shledy.deployHost')
    require(re.fullmatch('[A-Za-z0-9][A-Za-z0-9_.-]*',HOST),'Configure git config shledy.deployHost SSH_ALIAS')
    require(git('remote','get-url','--push','origin')=='https://github.com/'+REPO+'.git','Wrong origin')
    run('git','fetch','origin','main')
    run('git','merge-base','--is-ancestor','origin/main','HEAD')
    gh('list','--limit','1')
    ssh('sudo -n true && test -f /var/www/shledy-alpha-0101/releases/alpha.json')
    published,previous=live()
    if args.resume:
        out=ROOT/'dist/publish'/current
        state=json.loads((out/'state.json').read_text())
        require(state['sha']==sha,'Resume requires the exact release commit')
        if published==current: return verify_live(current,out)
        note=Path('CHANGELOG.md').read_text(encoding='utf8').split('## v'+current+'\n\n',1)[1].splitlines()[0]
        return publish(current,sha,note,previous)
    require(KEY.is_file() and published==current,'Missing key or version mismatch. For interrupted releases use --resume.')
    require(not git('ls-remote','origin','refs/tags/v'+nxt),'Tag already exists')
    print('Preparing',nxt,flush=True)
    prepare(current,nxt,note,False)
    require(not git('status','--porcelain') and git('rev-parse','HEAD')==sha,'Source changed during build')
    bump(current,nxt,note)
    run('git','add','--',*FILES,'site/guides.js','CHANGELOG.md')
    run('git','diff','--cached','--check')
    run('git','-c','user.name=Shledy contributors','-c','user.email=contributors@shledy.invalid','commit','-m','Release Shledy '+nxt)
    sha=git('rev-parse','HEAD')
    out=ROOT/'dist/publish'/nxt
    files=[p for p in out.iterdir() if p.name not in ('checks','state.json','verify.tmp')]+[ROOT/'site'/n for n in SITE]
    (out/'state.json').write_text(json.dumps(dict(sha=sha,previous=previous,files={f.name:digest(f) for f in files})))
    print('To retry this exact release: .\\release.cmd --resume',flush=True)
    publish(nxt,sha,note,previous)

if __name__=='__main__':
    main()
