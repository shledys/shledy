// Windows 10/11 x64 ABI only. All imported names belong to the OS, not the workspace.
using System;using System.Text;using System.Collections.Generic;using System.ComponentModel;using System.Runtime.InteropServices;using System.Security.Principal;
internal static class W {
 internal const string K="kernel32.dll", A="advapi32.dll";
 [DllImport("userenv.dll",CharSet=CharSet.Unicode)]internal static extern int DeriveAppContainerSidFromAppContainerName(string name,out IntPtr sid);
 [DllImport(A)]internal static extern IntPtr FreeSid(IntPtr sid);
 [DllImport(K,SetLastError=true)]internal static extern bool CloseHandle(IntPtr h);
 [DllImport(K,SetLastError=true,CharSet=CharSet.Unicode)]internal static extern IntPtr CreateJobObject(IntPtr security,string name);
 [DllImport(K,SetLastError=true)]internal static extern bool SetInformationJobObject(IntPtr j,int kind,ref Limits limits,uint size);
 [DllImport(K,SetLastError=true)]internal static extern bool QueryInformationJobObject(IntPtr j,int kind,out Accounting a,uint size,IntPtr ret);
 [StructLayout(LayoutKind.Sequential)]internal struct Activity {internal Accounting counts;internal IO io;}
 [DllImport(K,SetLastError=true,EntryPoint="QueryInformationJobObject")]internal static extern bool QueryJobIo(IntPtr j,int kind,out Activity a,uint size,IntPtr ret);
 [DllImport(K,SetLastError=true)]internal static extern bool IsProcessInJob(IntPtr p,IntPtr j,out bool yes);
 [DllImport(K,SetLastError=true)]internal static extern bool TerminateJobObject(IntPtr j,uint code);
 [DllImport(K,SetLastError=true)]internal static extern bool InitializeProcThreadAttributeList(IntPtr list,int n,int flags,ref IntPtr size);
 [DllImport(K,SetLastError=true)]internal static extern bool UpdateProcThreadAttribute(IntPtr a,uint flags,IntPtr key,IntPtr v,IntPtr size,IntPtr prev,IntPtr len);
 [DllImport(K)]internal static extern void DeleteProcThreadAttributeList(IntPtr a);
 [DllImport(K,SetLastError=true)]internal static extern bool CreatePipe(out IntPtr read,out IntPtr write,ref SA sa,uint size);
 [DllImport(K,SetLastError=true)]internal static extern bool SetHandleInformation(IntPtr h,uint mask,uint flags);
 [DllImport(K,CharSet=CharSet.Unicode,SetLastError=true,ExactSpelling=true)]internal static extern bool CreateProcessW(string exe,StringBuilder cmd,IntPtr processAttr,IntPtr threadAttr,bool inherit,uint flags,IntPtr env,string cwd,ref StartupEx si,out PI pi);
 [DllImport(K,SetLastError=true)]internal static extern uint ResumeThread(IntPtr thread);
 [DllImport(K,SetLastError=true)]internal static extern uint WaitForSingleObject(IntPtr h,uint ms);
 [DllImport(K,SetLastError=true)]internal static extern bool GetExitCodeProcess(IntPtr h,out uint code);
 [DllImport(A,SetLastError=true)]internal static extern bool OpenProcessToken(IntPtr process,uint access,out IntPtr token);
 [DllImport(A,SetLastError=true)]internal static extern bool GetTokenInformation(IntPtr token,int kind,IntPtr buf,int len,out int required);
 [DllImport(A,CharSet=CharSet.Unicode,SetLastError=true)]internal static extern bool ConvertStringSecurityDescriptorToSecurityDescriptor(string s,uint revision,out IntPtr sd,IntPtr size);
 [DllImport(A,SetLastError=true)]internal static extern bool GetSecurityDescriptorSacl(IntPtr sd,out bool has,out IntPtr sacl,out bool def);
 [DllImport(A,CharSet=CharSet.Unicode,SetLastError=true)]internal static extern uint SetNamedSecurityInfo(string p,int type,uint info,IntPtr owner,IntPtr group,IntPtr dacl,IntPtr sacl);
 [DllImport(K)]internal static extern IntPtr LocalFree(IntPtr p);
 [DllImport(K,SetLastError=true,CharSet=CharSet.Unicode)]internal static extern bool SetDefaultDllDirectories(uint flags);
 [StructLayout(LayoutKind.Sequential)]internal struct Basic {internal long processTime,jobTime;internal uint flags;internal UIntPtr min,max;internal uint active;internal UIntPtr affinity;internal uint priority,schedule;}
 [StructLayout(LayoutKind.Sequential)]internal struct IO {internal ulong rr,ww,oo,r,w,o;}
 [StructLayout(LayoutKind.Sequential)]internal struct Limits {internal Basic basic;internal IO io;internal UIntPtr pm,jm,peakp,peakj;}
 [StructLayout(LayoutKind.Sequential)]internal struct Accounting {internal long user,kernel,periodUser,periodKernel;internal uint faults,total,active,terminated;}
 [StructLayout(LayoutKind.Sequential)]internal struct SA {internal int size;internal IntPtr sd;internal int inherit;}
 [StructLayout(LayoutKind.Sequential)]internal struct Caps {internal IntPtr sid,capabilities;internal uint count,reserved;}
 [StructLayout(LayoutKind.Sequential,CharSet=CharSet.Unicode)]internal struct SI {internal int size;internal IntPtr reserved,desktop,title;internal uint x,y,width,height,xc,yc,fill,flags;internal ushort show,cb;internal IntPtr lpReserved2,stdin,stdout,stderr;}
 [StructLayout(LayoutKind.Sequential)]internal struct StartupEx {internal SI si;internal IntPtr attributes;}
 [StructLayout(LayoutKind.Sequential)]internal struct PI {internal IntPtr process,thread;internal uint pid,tid;}
 internal static void OK(bool b,string which){if(!b)throw new Guard(which+"_"+Marshal.GetLastWin32Error());}
 internal static void Close(ref IntPtr h){if(h!=IntPtr.Zero){CloseHandle(h);h=IntPtr.Zero;}}
 internal static int Size(Type t){return Marshal.SizeOf(t);}
 internal static T Token<T>(IntPtr h,int n,Func<IntPtr,T> callback){
  int len;GetTokenInformation(h,n,IntPtr.Zero,0,out len);if(len<=0||len>1048576)throw new Guard("TOKEN_SIZE_"+n+"_"+Marshal.GetLastWin32Error());IntPtr p=Marshal.AllocHGlobal(len);
  try{OK(GetTokenInformation(h,n,p,len,out len),"TOKEN_"+n);return callback(p);}finally{Marshal.FreeHGlobal(p);}
 }

 [DllImport(A,SetLastError=true)]static extern bool DuplicateToken(IntPtr existing,int level,out IntPtr duplicate);
 [StructLayout(LayoutKind.Sequential)]struct Mapping {internal uint read,write,execute,all;}
 [DllImport(A,SetLastError=true)]static extern bool AccessCheck(IntPtr sd,IntPtr impersonation,uint desired,ref Mapping map,IntPtr privilegeSet,ref uint length,out uint granted,out bool allowed);
 static bool Allows(IntPtr impersonation,string sddl){IntPtr sd;OK(ConvertStringSecurityDescriptorToSecurityDescriptor(sddl,1,out sd,IntPtr.Zero),"PROBE_DESCRIPTOR");
  try{var m=new Mapping{read=0x120089,write=0x120116,execute=0x1200a0,all=0x1F01FF};uint n=4096,granted;bool allowed;IntPtr p=Marshal.AllocHGlobal((int)n);try{OK(AccessCheck(sd,impersonation,1,ref m,p,ref n,out granted,out allowed),"PROBE_ACCESSCHECK");return allowed&&(granted&1)==1;}finally{Marshal.FreeHGlobal(p);}}finally{LocalFree(sd);}}
 static void CheckEffectiveLpac(IntPtr token,SecurityIdentifier wanted){
  IntPtr d;OK(DuplicateToken(token,2,out d),"DUPLICATE_TEST_TOKEN");try{
   // O/G required for AccessCheck. Everyone supplies the ordinary identity pass; only the unique package may satisfy the restricted-package pass.
   string prefix="O:SYG:SYD:P(A;;0x1;;;WD)";
   if(!Allows(d,prefix+"(A;;0x1;;;"+wanted.Value+")")||Allows(d,prefix+"(A;;0x1;;;AC)")||Allows(d,prefix))throw new Guard("LPAC_EFFECTIVE_DACL_FAILED");
  }finally{Close(ref d);}
  IntPtr data=Marshal.AllocHGlobal(4);try{int n;if(GetTokenInformation(token,46,data,4,out n)){if(n!=4||Marshal.ReadInt32(data)!=1)throw new Guard("NOT_LPAC");}else{int err=Marshal.GetLastWin32Error();if(err!=87)throw new Guard("LPAC_TOKEN_QUERY_"+err);}}finally{Marshal.FreeHGlobal(data);}
 }

 [DllImport("kernelbase.dll",CharSet=CharSet.Unicode,SetLastError=true)]static extern bool DeriveCapabilitySidsFromName(string name,out IntPtr groups,out uint ng,out IntPtr caps,out uint nc);
 [StructLayout(LayoutKind.Sequential)]struct SidAttr {internal IntPtr sid;internal uint flags;}
 internal sealed class RegistryCapability:IDisposable {
  internal IntPtr sid,pair;internal SecurityIdentifier identity;
  internal RegistryCapability(){IntPtr gs,cs;uint n,m;OK(DeriveCapabilitySidsFromName("registryRead",out gs,out n,out cs,out m),"DERIVE_REGISTRY_CAPABILITY");
   try{if(m!=1)throw new Guard("REGISTRY_CAP_COUNT");sid=Marshal.ReadIntPtr(cs);identity=new SecurityIdentifier(sid);pair=Marshal.AllocHGlobal(Size(typeof(SidAttr)));Marshal.StructureToPtr(new SidAttr{sid=sid,flags=4},pair,false);}
   finally{for(uint i=0;i<n;i++)LocalFree(Marshal.ReadIntPtr(gs,(int)i*IntPtr.Size));LocalFree(gs);if(m!=1){for(uint i=0;i<m;i++)LocalFree(Marshal.ReadIntPtr(cs,(int)i*IntPtr.Size));}LocalFree(cs);}}
  public void Dispose(){if(pair!=IntPtr.Zero)Marshal.FreeHGlobal(pair);if(sid!=IntPtr.Zero)LocalFree(sid);}
 }
 static void PrivateRegistry(IntPtr primary){
  string key="Software\\LocalCodingAgentFixture"+Guid.NewGuid().ToString("N"),me=WindowsIdentity.GetCurrent().User.Value;var security=new System.Security.AccessControl.RegistrySecurity();
  security.SetAccessRuleProtection(true,false);security.AddAccessRule(new System.Security.AccessControl.RegistryAccessRule(new SecurityIdentifier(me),System.Security.AccessControl.RegistryRights.FullControl,System.Security.AccessControl.AccessControlType.Allow));
  using(var write=Microsoft.Win32.Registry.CurrentUser.CreateSubKey(key,Microsoft.Win32.RegistryKeyPermissionCheck.ReadWriteSubTree,Microsoft.Win32.RegistryOptions.Volatile,security)){write.SetValue("fixture","synthetic");}
  try{using(var verify=Microsoft.Win32.Registry.CurrentUser.OpenSubKey(key)){if(verify==null||(string)verify.GetValue("fixture")!="synthetic")throw new Guard("REGISTRY_CANARY_NOT_CREATED");}
   IntPtr d;OK(DuplicateToken(primary,2,out d),"REGISTRY_IMPERSONATION");try{using(WindowsIdentity.Impersonate(d)){
    IntPtr val;int e=RegOpenKeyEx((IntPtr)(unchecked((int)0x80000003)),me+"\\"+key,0,1,out val);if(e==0){RegCloseKey(val);throw new Guard("PRIVATE_REGISTRY_VISIBLE");}if(e!=5)throw new Guard("REGISTRY_CANARY_NOT_DENIED_"+e);
   }}finally{Close(ref d);}
  }finally{Microsoft.Win32.Registry.CurrentUser.DeleteSubKey(key,true);using(var after=Microsoft.Win32.Registry.CurrentUser.OpenSubKey(key)){if(after!=null)throw new Guard("REGISTRY_CANARY_CLEANUP");}}
 }
 [DllImport(A,CharSet=CharSet.Unicode)]static extern int RegOpenKeyEx(IntPtr baseKey,string sub,uint options,uint access,out IntPtr key);
 [DllImport(A)]static extern int RegCloseKey(IntPtr key);
 internal static void Attest(IntPtr proc,IntPtr job,SecurityIdentifier wanted,SecurityIdentifier registry,bool proveRegistry){
  bool inJob;OK(IsProcessInJob(proc,job,out inJob),"JOB_MEMBERSHIP");if(!inJob)throw new Guard("JOB_NOT_ASSIGNED");
  IntPtr t;OK(OpenProcessToken(proc,8|2,out t),"OPEN_TOKEN");
  try{if(Token<int>(t,29,Marshal.ReadInt32)!=1)throw new Guard("NOT_APPCONTAINER");CheckEffectiveLpac(t,wanted);
   if(!Token<bool>(t,30,p=>Marshal.ReadInt32(p)==1&&new SecurityIdentifier(Marshal.ReadIntPtr(p,IntPtr.Size)).Equals(registry)&&(Marshal.ReadInt32(p,IntPtr.Size*2)&4)!=0)||!Token<SecurityIdentifier>(t,31,p=>new SecurityIdentifier(Marshal.ReadIntPtr(p))).Equals(wanted))throw new Guard("CAPABILITIES_OR_IDENTITY");
   if(proveRegistry)PrivateRegistry(t);string il=Token<string>(t,25,p=>new SecurityIdentifier(Marshal.ReadIntPtr(p)).Value);if(il!="S-1-16-4096"&&il!="S-1-16-0")throw new Guard("NOT_LOW_INTEGRITY");
  }finally{Close(ref t);}
 }
 internal static void Low(string path){IntPtr sd;OK(ConvertStringSecurityDescriptorToSecurityDescriptor("S:(ML;OICI;NW;;;LW)",1,out sd,IntPtr.Zero),"LOW_DESCRIPTOR");try{
  bool has,def;IntPtr acl;OK(GetSecurityDescriptorSacl(sd,out has,out acl,out def),"LOW_SACL");if(!has)throw new Guard("LOW_SACL_MISSING");uint error=SetNamedSecurityInfo(path,1,0x10,IntPtr.Zero,IntPtr.Zero,IntPtr.Zero,acl);if(error!=0)throw new Guard("LOW_LABEL_"+error);
 }finally{LocalFree(sd);}}
 internal sealed class Attr : IDisposable {
  internal IntPtr list;bool made;List<IntPtr> alloc=new List<IntPtr>();
  internal Attr(int n){IntPtr size=IntPtr.Zero;InitializeProcThreadAttributeList(IntPtr.Zero,n,0,ref size);if(size.ToInt64()<=0||size.ToInt64()>65536)throw new Guard("ATTRIBUTE_SIZE");list=Marshal.AllocHGlobal(size);try{OK(InitializeProcThreadAttributeList(list,n,0,ref size),"ATTRIBUTE_INIT");made=true;}catch{Marshal.FreeHGlobal(list);throw;}}
  internal void Add(int key,object val){int n=Marshal.SizeOf(val);IntPtr p=Marshal.AllocHGlobal(n);alloc.Add(p);Marshal.StructureToPtr(val,p,false);Put(key,p,n);}
  internal void Handles(int key,params IntPtr[] vals){int n=IntPtr.Size*vals.Length;IntPtr p=Marshal.AllocHGlobal(n);alloc.Add(p);Marshal.Copy(vals,0,p,vals.Length);Put(key,p,n);}
  void Put(int key,IntPtr p,int n){OK(UpdateProcThreadAttribute(list,0,(IntPtr)(0x20000|key),p,(IntPtr)n,IntPtr.Zero,IntPtr.Zero),"ATTRIBUTE_"+key);}
  public void Dispose(){if(made){DeleteProcThreadAttributeList(list);made=false;}if(list!=IntPtr.Zero){Marshal.FreeHGlobal(list);list=IntPtr.Zero;}foreach(IntPtr p in alloc)Marshal.FreeHGlobal(p);alloc.Clear();}
 }
}
internal sealed class Guard:Exception {internal Guard(string code):base(code){}}
