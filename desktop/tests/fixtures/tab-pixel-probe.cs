using System;
using System.Diagnostics;
using System.Globalization;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Threading;

// Test-only OS input and screen-pixel timing. No renderer state is accepted as
// evidence that a native view is visible or that its controls receive input.
class TabPixelProbe {
  [DllImport("user32.dll")] static extern IntPtr GetDC(IntPtr window);
  [DllImport("user32.dll")] static extern int ReleaseDC(IntPtr window, IntPtr dc);
  [DllImport("gdi32.dll")] static extern bool GdiFlush();
  [DllImport("gdi32.dll")] static extern IntPtr CreateCompatibleDC(IntPtr dc);
  [DllImport("gdi32.dll")] static extern bool DeleteDC(IntPtr dc);
  [DllImport("gdi32.dll")] static extern bool DeleteObject(IntPtr value);
  [DllImport("gdi32.dll")] static extern IntPtr SelectObject(IntPtr dc, IntPtr value);
  [DllImport("gdi32.dll")] static extern bool BitBlt(IntPtr target,int x,int y,int w,int h,IntPtr source,int sx,int sy,uint op);
  [DllImport("gdi32.dll")] static extern IntPtr CreateDIBSection(IntPtr dc,ref BitmapInfo info,uint usage,out IntPtr bits,IntPtr section,uint offset);
  [StructLayout(LayoutKind.Sequential)] struct BitmapInfo {
    public uint Size; public int Width, Height; public ushort Planes, BitCount;
    public uint Compression, SizeImage; public int XPels,YPels; public uint Used,Important;
  }
  [DllImport("user32.dll")] static extern bool SetCursorPos(int x, int y);
  [StructLayout(LayoutKind.Sequential)] struct Point { public int X,Y; }
  [DllImport("user32.dll")] static extern bool GetCursorPos(out Point point);
  [DllImport("user32.dll")] static extern IntPtr WindowFromPoint(Point point);
  [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr h, uint flag);
  [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] static extern short GetAsyncKeyState(int key);
  static IntPtr owner;
  static bool moved;
  static Point last;
  static bool StillAtTarget() {
    Point cursor;
    return GetCursorPos(out cursor) && Math.Abs(cursor.X-last.X)<=1 && Math.Abs(cursor.Y-last.Y)<=1;
  }
  [DllImport("user32.dll")] static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] static extern int GetSystemMetrics(int metric);
  [DllImport("user32.dll")] static extern uint SendInput(uint count, Input[] inputs, int size);
  [StructLayout(LayoutKind.Sequential)] struct Mouse { public int X,Y; public uint Data,Flags,Time; public UIntPtr Extra; }
  [StructLayout(LayoutKind.Sequential)] struct Input { public uint Type; public Mouse Mouse; }
  static void Click(int x, int y, bool focusOnly=false) {
    if (owner == IntPtr.Zero) throw new Exception("Missing fixture handle.");
    if (GetAncestor(WindowFromPoint(new Point { X=x, Y=y }),2)!=owner)
      throw new Exception("Test target obscured. Stopping input.");
    if (!focusOnly && GetForegroundWindow()!=owner) throw new Exception("Fixture lost foreground focus. Stopping input.");
    if (moved && !StillAtTarget()) throw new Exception("Pointer moved. Stopping input.");
    foreach(int key in new int[]{1,2,16,17,18,91,92}) {
      if(GetAsyncKeyState(key)<0)throw new Exception("Mouse button or modifier held. Stopping input.");
    }
    var absoluteX=(int)((x-GetSystemMetrics(76)+0.5)*65536/GetSystemMetrics(78));
    var absoluteY=(int)((y-GetSystemMetrics(77)+0.5)*65536/GetSystemMetrics(79));
    var inputs=new Input[3];
    for(int i=0;i<3;i++) inputs[i].Mouse=new Mouse{X=absoluteX,Y=absoluteY,Flags=0xc001u | (i==1?2u:i==2?4u:0u)};
    if(SendInput(3,inputs,Marshal.SizeOf(typeof(Input)))!=3)throw new Exception("OS input injection failed");
    last = new Point { X=x, Y=y }; moved = true;
  }
  class Capture : IDisposable {
    IntPtr source, target, bitmap, previous, bits; int x,y,width,height;
    public Capture(int ax,int ay,int bx,int by) {
      x=Math.Min(ax,bx);y=Math.Min(ay,by);width=Math.Abs(ax-bx)+1;height=Math.Abs(ay-by)+1;
      source=GetDC(IntPtr.Zero);target=CreateCompatibleDC(source);
      var info=new BitmapInfo {Size=40,Width=width,Height=-height,Planes=1,BitCount=32};
      bitmap=CreateDIBSection(source,ref info,0,out bits,IntPtr.Zero,0);previous=SelectObject(target,bitmap);
    }
    public void Read(){BitBlt(target,0,0,width,height,source,x,y,0x00cc0020);GdiFlush();}
    public uint Pixel(int px,int py){return (uint)Marshal.ReadInt32(bits,((py-y)*width+px-x)*4)&0xffffff;}
    public void Dispose(){SelectObject(target,previous);DeleteObject(bitmap);DeleteDC(target);ReleaseDC(IntPtr.Zero,source);}
  }
  static string Number(double n) { return n.ToString("F3", CultureInfo.InvariantCulture); }
  static int Main(string[] args) {
    SetProcessDPIAware();
    Point initial;
    if (args.Length != 1 || !GetCursorPos(out initial)) return 2;
    owner = new IntPtr(long.Parse(args[0], CultureInfo.InvariantCulture));
    try { Measure(); return 0; }
    catch(Exception error) { Console.Error.WriteLine(error.Message); return 1; }
    finally { if(moved && StillAtTarget()) SetCursorPos(initial.X,initial.Y); }
  }
  static void Measure() {
    string line;
    while ((line = Console.ReadLine()) != null) {
      var v = Array.ConvertAll(line.Split(','), int.Parse);
      if (!moved && GetForegroundWindow()!=owner) {
        // Windows sometimes shows a newly spawned topmost window without
        // activating it. Only a verified blank point inside the fixture may
        // receive the initial focus click, before timing starts.
        Click(v[4],v[5],true);
        Thread.Sleep(150);
      }
      var capture = new Capture(v[2],v[3],v[4],v[5]);
      // Initialize the screen-read pipeline before timing the user's input.
      // Capturer setup is measurement overhead, not part of a tab switch.
      capture.Read();
      var timer = Stopwatch.StartNew();
      double controls = -1, visible = -1, usable = -1;
      int unexpected = 0, samples = 0;
      var unexpectedColors = new HashSet<uint>();
      try {
        Click(v[0],v[1]);
        while (timer.ElapsedMilliseconds < 10000) {
          capture.Read();
          if (controls < 0 && capture.Pixel(v[2],v[3]) == 0xff00ff) controls = timer.Elapsed.TotalMilliseconds;
          uint body = capture.Pixel(v[4],v[5]); samples++;
          if (body == (uint)v[6]) { visible = timer.Elapsed.TotalMilliseconds; break; }
          if (body != (uint)v[7]) { unexpected++; unexpectedColors.Add(body); }
          Thread.Sleep(1);
        }
        if (visible >= 0) {
          Click(v[8],v[9]);
          while (timer.ElapsedMilliseconds < 10000) {
            capture.Read();
            if (controls < 0 && capture.Pixel(v[2],v[3]) == 0xff00ff) controls = timer.Elapsed.TotalMilliseconds;
            if (capture.Pixel(v[4],v[5]) == 0x102030) { usable = timer.Elapsed.TotalMilliseconds; break; }
            Thread.Sleep(1);
          }
        }
        var colors = new List<string>();
        foreach (var color in unexpectedColors) colors.Add("\"#" + color.ToString("x6") + "\"");
        Console.WriteLine("{\"controlsMs\":"+Number(controls)+",\"visibleMs\":"+Number(visible)+",\"usableMs\":"+Number(usable)+",\"unexpectedSamples\":"+unexpected+",\"unexpectedColors\":["+string.Join(",", colors)+"],\"samples\":"+samples+"}");
      } finally { capture.Dispose(); }
    }
  }
}
