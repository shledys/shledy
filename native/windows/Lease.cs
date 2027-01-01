using System;using System.IO;using System.Diagnostics;using System.Threading;using System.Runtime.InteropServices;using System.Text.RegularExpressions;
// This independent guardian, not the workload, owns the unique per-job profile. Broker death -> EOF -> cleanup.
// It never accepts a pre-existing identity and never enumerates other profiles.
internal sealed class Lease:IDisposable{
 [DllImport("userenv.dll",CharSet=CharSet.Unicode)]static extern int CreateAppContainerProfile(string name,string label,string description,IntPtr caps,uint count,out IntPtr sid);
 [DllImport("userenv.dll",CharSet=CharSet.Unicode)]static extern int GetAppContainerFolderPath(string sid,out IntPtr owned);
 [DllImport("userenv.dll",CharSet=CharSet.Unicode)]static extern int DeleteAppContainerProfile(string name);
 internal readonly string Name;Process guardian;bool closed;
 internal Lease(){Name="lca.s3."+Guid.NewGuid().ToString("N");string exe=typeof(Lease).Assembly.Location;
 var p=new ProcessStartInfo(exe,"--guard "+Name){UseShellExecute=false,CreateNoWindow=true,WorkingDirectory=Path.GetDirectoryName(exe),RedirectStandardInput=true,RedirectStandardOutput=true,RedirectStandardError=true};p.EnvironmentVariables.Clear();p.EnvironmentVariables["SystemRoot"]=Environment.GetFolderPath(Environment.SpecialFolder.Windows);guardian=Process.Start(p);
 string msg=guardian.StandardOutput.ReadLine();if(msg!="READY"){guardian.StandardInput.Close();guardian.WaitForExit(6000);guardian.Dispose();guardian=null;throw new Guard(msg!=null&&Regex.IsMatch(msg,@"^PROFILE_[A-Z_]+[0-9-]*$")?msg:"PROFILE_GUARD_START");}}
 internal bool Alive{get{return guardian!=null&&!guardian.HasExited;}}
 public void Dispose(){if(closed)return;closed=true;if(guardian==null)return;try{guardian.StandardInput.Close();if(!guardian.WaitForExit(9000)||guardian.ExitCode!=0||guardian.StandardOutput.ReadToEnd().Trim()!="CLEAN")throw new Guard("PROFILE_CLEANUP_UNCONFIRMED");}finally{guardian.Dispose();guardian=null;}}
 internal static int GuardMain(string name){if(!Regex.IsMatch(name,@"^lca\.s3\.[a-f0-9]{32}$"))return 64;IntPtr sid;int created=CreateAppContainerProfile(name,"Local coding agent scratch","Temporary restricted per-job application identity",IntPtr.Zero,0,out sid);
 if(created!=0){Console.WriteLine("PROFILE_CREATE_"+created);return 3;}string location=null;IntPtr path;int fh=GetAppContainerFolderPath(new System.Security.Principal.SecurityIdentifier(sid).Value,out path);if(fh==0&&path!=IntPtr.Zero){try{string exact=Marshal.PtrToStringUni(path);for(var here=new DirectoryInfo(exact);here!=null;here=here.Parent){if(String.Equals(here.Name,name,StringComparison.OrdinalIgnoreCase)){location=here.FullName;break;}}}finally{Marshal.FreeCoTaskMem(path);}}
 try{if(location==null){Console.WriteLine("PROFILE_FOLDER_UNCONFIRMED");Console.Out.Flush();}else{Console.WriteLine("READY");Console.Out.Flush();try{Console.In.ReadLine();}catch(IOException){}}}catch(IOException){}
 finally{if(sid!=IntPtr.Zero)W.FreeSid(sid);}
 for(int i=0;i<15;i++){int hr=DeleteAppContainerProfile(name);if(hr==0&&(location==null||!Directory.Exists(location))){try{Console.WriteLine("CLEAN");Console.Out.Flush();}catch(IOException){}return 0;}Thread.Sleep(180);}
 try{Console.WriteLine("PROFILE_CLEANUP_UNCONFIRMED");}catch(IOException){}return 4;
 }
}