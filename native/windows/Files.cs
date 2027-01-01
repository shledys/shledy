using System;using System.IO;using System.Collections.Generic;using System.Runtime.InteropServices;
internal static class Files {
 [StructLayout(LayoutKind.Sequential,CharSet=CharSet.Unicode)]struct ST {internal long bytes;[MarshalAs(UnmanagedType.ByValTStr,SizeConst=296)]internal string name;}
 [StructLayout(LayoutKind.Sequential)]struct Info {internal uint attr,ct1,ct2,at1,at2,mt1,mt2,vol,hi,lo,links,i1,i2;}
 [DllImport("kernel32.dll",CharSet=CharSet.Unicode,SetLastError=true)]static extern IntPtr FindFirstStreamW(string name,int level,out ST data,int flags);
 [DllImport("kernel32.dll",CharSet=CharSet.Unicode,SetLastError=true)]static extern bool FindNextStreamW(IntPtr h,out ST data);
 [DllImport("kernel32.dll",SetLastError=true)]static extern bool FindClose(IntPtr h);
 [DllImport("kernel32.dll",CharSet=CharSet.Unicode,SetLastError=true)]static extern IntPtr CreateFileW(string path,uint access,uint share,IntPtr sa,uint create,uint flags,IntPtr template);
 [DllImport("kernel32.dll",SetLastError=true)]static extern bool GetFileInformationByHandle(IntPtr file,out Info info);
 static readonly IntPtr bad=(IntPtr)(-1);
 static void Test(string p,bool directory){if((File.GetAttributes(p)&FileAttributes.ReparsePoint)!=0)throw new Guard("REPARSE_POINT");
  string path=@"\\?\"+p;ST s;IntPtr h=FindFirstStreamW(path,0,out s,0);if(h==bad){int e=Marshal.GetLastWin32Error();if(e!=38)throw new Guard("STREAM_ENUM_"+e);}
  else try{do{if(s.name!="::$DATA")throw new Guard("ALTERNATE_STREAM");}while(FindNextStreamW(h,out s));if(Marshal.GetLastWin32Error()!=38)throw new Guard("STREAM_ENUM_INCOMPLETE");}finally{FindClose(h);}
  if(!directory){h=CreateFileW(path,0,7,IntPtr.Zero,3,0x00200000,IntPtr.Zero);W.OK(h!=bad,"FILE_IDENTITY");try{Info i;W.OK(GetFileInformationByHandle(h,out i),"FILE_INFORMATION");if(i.links!=1||(i.attr&0x400)!=0)throw new Guard("ALIASED_FILE");}finally{W.Close(ref h);}}
 }
 internal static void CheckTree(string root){CheckTree(root,false);}
 internal static void CheckTree(string root,bool sdk){
  int maxCount=sdk?24000:4096;long maxBytes=(sdk?1536L:160L)*1024*1024;
  var todo=new Stack<string>();todo.Push(root);int count=0;long bytes=0;
  while(todo.Count>0){string parent=todo.Pop();Test(parent,true);foreach(string p in Directory.EnumerateFileSystemEntries(parent)){
   if(++count>maxCount)throw new Guard("FILE_COUNT_LIMIT");FileAttributes at=File.GetAttributes(p);if((at&FileAttributes.ReparsePoint)!=0)throw new Guard("REPARSE_POINT");
   if((at&FileAttributes.Directory)!=0){todo.Push(p);continue;}Test(p,false);long size=new FileInfo(p).Length;bytes=checked(bytes+size);if(bytes>maxBytes||size>maxBytes)throw new Guard("TREE_SIZE_LIMIT");
  }}
 }
}
