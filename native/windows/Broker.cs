using System;using System.IO;using System.Text;using System.Diagnostics;using System.Collections.Generic;using System.Linq;using System.Threading;using System.Runtime.InteropServices;using System.Security.Principal;using System.Security.AccessControl;using System.Web.Script.Serialization;using Microsoft.Win32.SafeHandles;using System.Globalization;
internal sealed class Req {public int version{get;set;} public string root{get;set;}public string node{get;set;}public string nodeSha256{get;set;}public string[] argv{get;set;}public string input{get;set;}public bool readOnly{get;set;}public bool registryCanary{get;set;}public bool projectLeaf{get;set;}public int timeoutMs{get;set;}public bool signalTree{get;set;}public bool witnessTree{get;set;}public bool boundSetup{get;set;}}
internal sealed class Result {public Lifecycle lifecycle;public int version=1;public string kind="refused",code="BROKER_UNINITIALIZED",stdout="",stderr="",projectReport="";public int? exitCode=null;public bool attested=false,reaped=false;}
internal static class Program {
 const int cap=384*1024;static readonly UTF8Encoding U=new UTF8Encoding(false,true);static volatile bool stop;static readonly Lifecycle life=new Lifecycle();static bool resumed;static int total;static volatile bool excessive;
 static void OwnGrant(string p,SecurityIdentifier sid,FileSystemRights rights,bool inherit,bool low){
  FileAttributes attrs=File.GetAttributes(p);if((attrs&FileAttributes.ReparsePoint)!=0)throw new Guard("REPARSE_BEFORE_LAUNCH");
  InheritanceFlags i=inherit?InheritanceFlags.ContainerInherit|InheritanceFlags.ObjectInherit:InheritanceFlags.None;
  var rule=new FileSystemAccessRule(sid,rights,i,PropagationFlags.None,AccessControlType.Allow);
  if((attrs&FileAttributes.Directory)!=0){var acl=Directory.GetAccessControl(p,AccessControlSections.Access);acl.AddAccessRule(rule);Directory.SetAccessControl(p,acl);}
  else{var acl=File.GetAccessControl(p,AccessControlSections.Access);acl.AddAccessRule(rule);File.SetAccessControl(p,acl);}
  if(low)W.Low(p);
 }
 static void AllowTree(string p,SecurityIdentifier sid,bool write){Files.CheckTree(p);
  // Files/dirs already exist under this owned temporary copy; apply inherited DACL and integrity label.
  OwnGrant(p,sid,write?FileSystemRights.Modify:FileSystemRights.ReadAndExecute,true,write);
 }
 internal static string Quote(string s){if(s.IndexOf('\0')>=0)throw new Guard("ARGV_NUL");var b=new StringBuilder("\"");int sl=0;
  foreach(char c in s){if(c=='\\'){sl++;continue;}if(c=='"'){b.Append('\\',sl*2+1).Append('"');sl=0;continue;}b.Append('\\',sl).Append(c);sl=0;}return b.Append('\\',sl*2).Append('"').ToString();}
 static string SafeDir(string path){if(String.IsNullOrEmpty(path)||!Path.IsPathRooted(path)||path.StartsWith(@"\\",StringComparison.Ordinal)||path.IndexOf(':',2)>=0)throw new Guard("LOCAL_PATH_REQUIRED");
  string r=Path.GetFullPath(path);if(!String.Equals(r,path,StringComparison.OrdinalIgnoreCase))throw new Guard("CANONICAL_PATH_REQUIRED");for(var d=new DirectoryInfo(r);d!=null;d=d.Parent){if((d.Attributes&FileAttributes.ReparsePoint)!=0)throw new Guard("REPARSE_ANCESTOR");}return r;}
 static Thread Start(ThreadStart fn){var t=new Thread(fn);t.IsBackground=true;t.Start();return t;}
 static void Pipe(out IntPtr read,out IntPtr write,bool inbound){var sa=new W.SA{size=W.Size(typeof(W.SA)),inherit=1};W.OK(W.CreatePipe(out read,out write,ref sa,0),"CREATE_PIPE");W.OK(W.SetHandleInformation(inbound?write:read,1,0),"PIPE_NOT_INHERITABLE");}
 static void Drain(IntPtr h,MemoryStream dst){try{using(var fs=new FileStream(new SafeFileHandle(h,true),FileAccess.Read,4096,false)){var b=new byte[8192];int n;while((n=fs.Read(b,0,b.Length))!=0){life.Output();int sum=Interlocked.Add(ref total,n);if(sum>cap){excessive=true;continue;}dst.Write(b,0,n);}}}catch(IOException){}catch(ObjectDisposedException){}}
 static void Input(IntPtr h,string text){try{using(var fs=new FileStream(new SafeFileHandle(h,true),FileAccess.Write,4096,false)){var bytes=U.GetBytes(text??"");fs.Write(bytes,0,bytes.Length);}}catch(IOException){}}
 static void Reap(IntPtr j,Result r){life.reapRequestedMs=life.Now;W.OK(W.TerminateJobObject(j,125),"JOB_TERMINATE");var sw=Stopwatch.StartNew();while(sw.ElapsedMilliseconds<2000){W.Accounting a;W.OK(W.QueryInformationJobObject(j,1,out a,(uint)W.Size(typeof(W.Accounting)),IntPtr.Zero),"JOB_ACCOUNTING");if(a.active==0){r.reaped=true;life.jobEmptyMs=life.Now;return;}Thread.Sleep(10);}life.jobNotEmptyAtLimit=true;throw new Guard("JOB_REAP_UNCONFIRMED");}
 static Result Run(Req q){var r=new Result();if(q.version!=1||q.argv==null||q.argv.Length<1||q.argv.Length>128||q.argv[0]!="node"||q.argv.Any(x=>x==null||x.Length>16384||x.Contains("\0"))||q.timeoutMs<1||q.timeoutMs>60000||(q.input!=null&&U.GetByteCount(q.input)>65536))throw new Guard("REQUEST_REJECTED");
  string root=SafeDir(q.root),work=SafeDir(Path.Combine(root,"work"));if(!Path.GetFileName(root).StartsWith("lca-win-",StringComparison.Ordinal))throw new Guard("OWNED_STAGE_REQUIRED");
  if(!Path.IsPathRooted(q.node)||Path.GetFileName(q.node)!="node.exe"||!File.Exists(q.node)||(File.GetAttributes(q.node)&FileAttributes.ReparsePoint)!=0)throw new Guard("RUNTIME_PATH");
  // Only the detached tree is ACL'd. The source/real home never receives an ACL.
  string runtime=Path.Combine(root,"runtime"),tmp=Path.Combine(root,"tmp");if(Directory.Exists(runtime)||Directory.Exists(tmp))throw new Guard("FRESH_ROOT_REQUIRED");
  string reportDir=Path.Combine(root,"report"),reportPath=Path.Combine(reportDir,"counts.json");
  if(q.projectLeaf){if(!q.readOnly||!String.IsNullOrEmpty(q.input)||Directory.Exists(reportDir)||File.Exists(reportDir))throw new Guard("LEAF_PROTOCOL");Directory.CreateDirectory(reportDir);using(var f=new FileStream(reportPath,FileMode.CreateNew,FileAccess.Write,FileShare.None)){}}
  Directory.CreateDirectory(runtime);Directory.CreateDirectory(tmp);string exe=Path.Combine(runtime,"node.exe");if(q.nodeSha256==null||!System.Text.RegularExpressions.Regex.IsMatch(q.nodeSha256,"^[a-f0-9]{64}$"))throw new Guard("RUNTIME_ADMISSION_REQUIRED");
  using(var hash=new System.Security.Cryptography.SHA256CryptoServiceProvider())
  using(var fi=new FileStream(q.node,FileMode.Open,FileAccess.Read,FileShare.Read))
  using(var fo=new FileStream(exe,FileMode.CreateNew,FileAccess.Write,FileShare.None))
  using(var cs=new System.Security.Cryptography.CryptoStream(fo,hash,System.Security.Cryptography.CryptoStreamMode.Write)){
   fi.CopyTo(cs,131072);cs.FlushFinalBlock();if(BitConverter.ToString(hash.Hash).Replace("-","").ToLowerInvariant()!=q.nodeSha256)throw new Guard("STALE_RUNTIME_ADMISSION");
  }life.runtimeCopyReadyMs=life.Now;
  IntPtr raw=IntPtr.Zero,j=IntPtr.Zero,env=IntPtr.Zero,ir=IntPtr.Zero,iw=IntPtr.Zero,orr=IntPtr.Zero,ow=IntPtr.Zero,er=IntPtr.Zero,ew=IntPtr.Zero;
  var pi=new W.PI();var output=new MemoryStream();var errors=new MemoryStream();Thread ot=null,et=null,it=null;bool started=false;
  using(var lease=new Lease())using(var capSid=new W.RegistryCapability())try{int hr=W.DeriveAppContainerSidFromAppContainerName(lease.Name,out raw);if(hr!=0)throw new Guard("DERIVE_SID_"+hr);
#if ARENA_SDK
   string warm=Path.Combine(root,"warm");
   if(Directory.Exists(warm)){Files.CheckTree(warm);Directory.Move(warm,Path.Combine(tmp,"gocache"));}
#endif
   var sid=new SecurityIdentifier(raw);OwnGrant(root,sid,FileSystemRights.Traverse,false,false);AllowTree(runtime,sid,false);AllowTree(work,sid,!q.readOnly);AllowTree(tmp,sid,true);
#if ARENA_SDK
   string sdk=SafeDir(Path.Combine(root,"sdk"));
   Files.CheckTree(sdk,true);
   OwnGrant(sdk,sid,FileSystemRights.ReadAndExecute,true,false);
#endif
   // This single low-integrity sink is diagnostic only. No directory creation/deletion access
   // and no grant to the user home, original source, or the trusted controller are needed.
   if(q.projectLeaf){OwnGrant(reportDir,sid,FileSystemRights.ReadAndExecute,false,false);OwnGrant(reportPath,sid,FileSystemRights.Read|FileSystemRights.Write,false,true);}
   j=W.CreateJobObject(IntPtr.Zero,null);W.OK(j!=IntPtr.Zero,"JOB_CREATE");var l=new W.Limits();l.basic.flags=0x2000|0x400|0x100|0x200|0x8|0x4;l.basic.jobTime=(long)Math.Min(65000,q.timeoutMs+5000)*10000;l.basic.active=12;l.pm=(UIntPtr)536870912u;l.jm=(UIntPtr)805306368u;
   W.OK(W.SetInformationJobObject(j,9,ref l,(uint)W.Size(typeof(W.Limits))),"JOB_LIMITS");
   Pipe(out ir,out iw,true);Pipe(out orr,out ow,false);Pipe(out er,out ew,false);var si=new W.StartupEx();si.si.size=W.Size(typeof(W.StartupEx));si.si.flags=0x100;si.si.stdin=ir;si.si.stdout=ow;si.si.stderr=ew;
   string win=Environment.GetFolderPath(Environment.SpecialFolder.Windows);if(!Path.IsPathRooted(win))throw new Guard("WINDOWS_DIRECTORY");string block="APPDATA="+tmp+"\0HOME="+tmp+"\0LOCALAPPDATA="+tmp+"\0PATH="+runtime+"\0SystemDrive="+Path.GetPathRoot(win).TrimEnd('\\')+"\0SystemRoot="+win+"\0TEMP="+tmp+"\0TMP="+tmp+"\0USERPROFILE="+tmp+"\0windir="+win+"\0\0";env=Marshal.StringToHGlobalUni(block);
   using(var at=new W.Attr(4)){at.Add(9,new W.Caps{sid=raw,capabilities=capSid.pair,count=1});at.Add(15,1);at.Handles(13,j);at.Handles(2,ir,ow,ew);si.attributes=at.list;
    string line=String.Join(" ",(new[]{exe}).Concat(q.argv.Skip(1)).Select(Quote));if(line.Length>=32766)throw new Guard("ARGV_LENGTH");
    W.OK(W.CreateProcessW(exe,new StringBuilder(line),IntPtr.Zero,IntPtr.Zero,true,0x00080000|0x400|0x4|0x08000000,env,work,ref si,out pi),"CREATE_LPAC_PROCESS");started=true;}
   W.Close(ref ir);W.Close(ref ow);W.Close(ref ew);W.Attest(pi.process,j,sid,capSid.identity,q.registryCanary);r.attested=true;
   IntPtr outp=orr,errp=er,inp=iw;orr=er=iw=IntPtr.Zero;ot=Start(()=>Drain(outp,output));et=Start(()=>Drain(errp,errors));it=Start(()=>Input(inp,q.input));
   var timer=Stopwatch.StartNew();long nextMemberSample=0;string rootImage=JobWitness.Image(pi.process);r.code=null;
   if(stop||(q.boundSetup&&life.Now>=q.timeoutMs)){r.kind=stop?"cancelled":"timeout";r.code=stop?"CANCELLED":"TIMEOUT";life.stopRequestedMs=life.Now;}
   else {W.OK(W.ResumeThread(pi.thread)!=UInt32.MaxValue,"RESUME");resumed=true;life.resumeMs=life.Now;r.kind="completed";while(true){
    W.Activity activity;W.OK(W.QueryJobIo(j,8,out activity,(uint)W.Size(typeof(W.Activity)),IntPtr.Zero),"JOB_IO_ACCOUNTING");if(activity.counts.active>=2&&!life.treeMs.HasValue&&life.Now>=nextMemberSample&&W.WaitForSingleObject(pi.process,0)==258){
     nextMemberSample=life.Now+50;string pair=JobWitness.Pair(j,pi,rootImage);if(pair!=null){life.treeMs=life.Now;if(q.signalTree||q.witnessTree){Console.Error.WriteLine(q.witnessTree?"MEMBERS "+pair:"TREE");Console.Error.Flush();}}
    }if(activity.io.w>64UL*1024*1024){r.kind="limit";r.code="JOB_WRITE_IO_LIMIT";break;}if(!lease.Alive)throw new Guard("PROFILE_GUARD_LOST");uint w=W.WaitForSingleObject(pi.process,12);if(w==0)break;if(w!=258)throw new Guard("WAIT_FAILED");if(stop){r.kind="cancelled";r.code="CANCELLED";break;}if(excessive){r.kind="limit";r.code="PROCESS_OUTPUT_LIMIT";break;}
    if((q.boundSetup?life.Now:timer.ElapsedMilliseconds)>=q.timeoutMs){r.kind="timeout";r.code="TIMEOUT";break;}}if(r.kind!="completed")life.stopRequestedMs=life.Now;}
   if(r.kind=="completed"){uint x;W.OK(W.GetExitCodeProcess(pi.process,out x),"EXIT_CODE");r.exitCode=unchecked((int)x);}
   Reap(j,r);if(!ot.Join(2500)||!et.Join(2500)||!it.Join(2500))throw new Guard("PIPE_DRAIN_TIMEOUT");
   if(excessive){r.kind="limit";r.code="PROCESS_OUTPUT_LIMIT";r.exitCode=null;}r.stdout=Convert.ToBase64String(output.ToArray());r.stderr=Convert.ToBase64String(errors.ToArray());
   if(r.kind=="completed"){Files.CheckTree(work);Files.CheckTree(tmp);
    // Drain only after all project processes are gone. Never parse project stdout as a report.
    if(q.projectLeaf){Files.CheckTree(reportDir);using(var f=new FileStream(reportPath,FileMode.Open,FileAccess.Read,FileShare.None)){long len=f.Length;if(len>0&&len<=512){byte[] data=new byte[(int)len];int at=0;while(at<data.Length){int n=f.Read(data,at,data.Length-at);if(n<=0)break;at+=n;}if(at==data.Length)r.projectReport=Convert.ToBase64String(data);}}}
   }return r;
  }finally{if(started&&!r.reaped&&j!=IntPtr.Zero)W.TerminateJobObject(j,125);W.Close(ref j);W.Close(ref pi.thread);W.Close(ref pi.process);W.Close(ref ir);W.Close(ref iw);W.Close(ref orr);W.Close(ref ow);W.Close(ref er);W.Close(ref ew);if(raw!=IntPtr.Zero)W.FreeSid(raw);if(env!=IntPtr.Zero)Marshal.FreeHGlobal(env);}
 }
 static string OneLine(TextReader rd){var s=new StringBuilder();for(int i=0;i<262144;i++){int c=rd.Read();if(c<0||c=='\n')return s.ToString();s.Append((char)c);}throw new Guard("REQUEST_SIZE");}
 static int Main(string[] args){if(args.Length==3&&args[0]=="--watch-members")return JobWitness.MainWatch(args[1],args[2]);if(args.Length==2&&args[0]=="--guard")return Lease.GuardMain(args[1]);if(args.Length!=0)return 64;var j=new JavaScriptSerializer{MaxJsonLength=2*1024*1024,RecursionLimit=16};var result=new Result();try{
  if(IntPtr.Size!=8||Environment.OSVersion.Platform!=PlatformID.Win32NT)throw new Guard("REQUIRES_WINDOWS_X64");
  W.OK(W.SetDefaultDllDirectories(0x800),"SYSTEM_DLL_DIRECTORY");AppContext.SetSwitch("Switch.System.IO.UseLegacyPathHandling",false);AppContext.SetSwitch("Switch.System.IO.BlockLongPaths",false);
  var input=new StreamReader(Console.OpenStandardInput(),U,false,4096);Req q=j.Deserialize<Req>(OneLine(input));if(q==null)throw new Guard("INVALID_REQUEST");
  Start(()=>{try{input.Read();}catch(IOException){}finally{stop=true;}});result=Run(q);life.releasedMs=life.Now;
 }catch(Guard e){result=new Result{kind=resumed||life.jobNotEmptyAtLimit||e.Message.Contains("CLEANUP")?"unknown":"refused",code=e.Message};}catch(Exception e){result=new Result{kind=resumed?"unknown":"refused",code="WINDOWS_"+e.GetType().Name+"_"+e.HResult};}
 result.lifecycle=life;byte[] msg=U.GetBytes(j.Serialize(result));using(Stream dst=Console.OpenStandardOutput()){dst.Write(msg,0,msg.Length);}return 0;}
}

// Broker-owned monotonic offsets; never serialize PIDs, paths or project bytes.
internal sealed class Lifecycle {
 internal readonly Stopwatch clock = Stopwatch.StartNew();
 public int version=1;
 public long? runtimeCopyReadyMs, resumeMs, treeMs, stopRequestedMs, reapRequestedMs, jobEmptyMs, releasedMs;
 public bool jobNotEmptyAtLimit;
 long firstOutput = -1;
 internal long Now { get { return clock.ElapsedMilliseconds; } }
 public long? diagnosticMs { get { long n=Interlocked.Read(ref firstOutput);return n<0?(long?)null:n; } }
 internal void Output(){Interlocked.CompareExchange(ref firstOutput,Now,-1);}
}

// Only for the synthetic broker-death probe. The second trusted process opens real
// synchronization handles and checks the kernel creation times while the job is alive.
// Holding process handles never keeps the job itself alive. No project marker is read.
internal static class JobWitness {
 const uint queryAndSync=0x100000|0x1000;
 [DllImport("kernel32.dll",SetLastError=true)]static extern IntPtr OpenProcess(uint access,bool inherit,uint pid);
 [DllImport("kernel32.dll",SetLastError=true)]static extern bool GetProcessTimes(IntPtr h,out long created,out long ended,out long kernel,out long user);
 [DllImport("kernel32.dll",SetLastError=true,EntryPoint="QueryInformationJobObject")]static extern bool Members(IntPtr job,int info,IntPtr buffer,uint size,IntPtr ret);
 static long Birth(IntPtr h){long x,y,z,w;W.OK(GetProcessTimes(h,out x,out y,out z,out w),"MEMBER_TIME");return x;}
 static string Item(uint p,long t){return p.ToString(CultureInfo.InvariantCulture)+":"+t.ToString(CultureInfo.InvariantCulture);}
 [DllImport("kernel32.dll",SetLastError=true,CharSet=CharSet.Unicode)]static extern bool QueryFullProcessImageName(IntPtr p,uint flags,StringBuilder path,ref uint size);
 internal static string Image(IntPtr p){int cap=512;while(cap<=32768){var buf=new StringBuilder(cap);uint n=(uint)cap;if(QueryFullProcessImageName(p,0,buf,ref n))return buf.ToString();
  if(Marshal.GetLastWin32Error()!=122||cap==32768)return null;cap=32768;}return null;}
 internal static string Pair(IntPtr job,W.PI pi,string rootImage){
  if(String.IsNullOrEmpty(rootImage))return null;
  bool rootIn;W.OK(W.IsProcessInJob(pi.process,job,out rootIn),"ROOT_MEMBERSHIP");if(!rootIn)return null;
  const int slots=16;int bytes=8+slots*IntPtr.Size;IntPtr b=Marshal.AllocHGlobal(bytes);
  try{W.OK(Members(job,3,b,(uint)bytes,IntPtr.Zero),"MEMBER_LIST");int count=Marshal.ReadInt32(b,4);if(count<2||count>slots)return null;
   for(int i=0;i<count;i++){long candidate=Marshal.ReadIntPtr(b,8+i*IntPtr.Size).ToInt64();if(candidate<=0||candidate>UInt32.MaxValue||(uint)candidate==pi.pid)continue;
    IntPtr hp=OpenProcess(queryAndSync,false,(uint)candidate);if(hp==IntPtr.Zero)continue;
    try{bool inJob;W.OK(W.IsProcessInJob(hp,job,out inJob),"CHILD_MEMBERSHIP");if(inJob&&String.Equals(rootImage,Image(hp),StringComparison.OrdinalIgnoreCase)&&W.WaitForSingleObject(hp,0)==258&&W.WaitForSingleObject(pi.process,0)==258)
       return Item(pi.pid,Birth(pi.process))+" "+Item((uint)candidate,Birth(hp));}finally{W.Close(ref hp);}
   }return null;
  }finally{Marshal.FreeHGlobal(b);}
 }
 static IntPtr Checked(string s){var a=s.Split(':');uint pid;long birth;
  if(a.Length!=2||!UInt32.TryParse(a[0],NumberStyles.None,CultureInfo.InvariantCulture,out pid)||pid==0||
    !Int64.TryParse(a[1],NumberStyles.None,CultureInfo.InvariantCulture,out birth)||birth<=0)throw new Guard("WITNESS_ID");
  IntPtr hp=OpenProcess(queryAndSync,false,pid);if(hp==IntPtr.Zero)throw new Guard("WITNESS_OPEN");try{
   if(Birth(hp)!=birth||W.WaitForSingleObject(hp,0)!=258)throw new Guard("WITNESS_IDENTITY");return hp;
  }catch{W.Close(ref hp);throw;}
 }
 internal static int MainWatch(string a,string b){IntPtr p=IntPtr.Zero,c=IntPtr.Zero;try{
  if(a.Split(':')[0]==b.Split(':')[0])return 64;p=Checked(a);c=Checked(b);
  Console.WriteLine("READY");Console.Out.Flush();var sw=Stopwatch.StartNew();
  foreach(IntPtr h in new[]{p,c}){long left=10000-sw.ElapsedMilliseconds;if(left<=0||W.WaitForSingleObject(h,(uint)left)!=0)return 3;}
  Console.WriteLine("EXITED");return 0;
 }catch{return 2;}finally{W.Close(ref p);W.Close(ref c);}}
}
