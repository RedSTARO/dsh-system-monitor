// Loaded once per active reader by Windows PowerShell's built-in Add-Type.
// No WMI queries, external tools, driver-specific SDKs or localized counter names.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Net.NetworkInformation;
using System.Runtime.InteropServices;
using System.Text.RegularExpressions;
using System.Web.Script.Serialization;

public static class DshWindowsMonitor
{
    [StructLayout(LayoutKind.Sequential)]
    struct PowerStatus
    {
        public byte Ac, Flags, Percent, Saver;
        public uint SecondsLeft, FullSeconds;
    }

    [DllImport("kernel32.dll")]
    static extern bool GetSystemPowerStatus(out PowerStatus power);

    static int[] Battery()
    {
        PowerStatus p;
        return GetSystemPowerStatus(out p) ? new int[] { p.Percent, p.Flags, p.Ac } : null;
    }

    static readonly Regex Virtual = new Regex(
        @"virtual|hyper-v|vethernet|vmware|loopback|tunnel|\b(tap|tun|vpn)\b|wintun|wireguard|tailscale|zerotier|wi-fi direct|wan miniport|npcap|openvpn",
        RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);

    static List<object> Network()
    {
        var rows = new List<object>();
        foreach (var nic in NetworkInterface.GetAllNetworkInterfaces())
        {
            if (nic.OperationalStatus != OperationalStatus.Up ||
                nic.NetworkInterfaceType == NetworkInterfaceType.Loopback ||
                nic.NetworkInterfaceType == NetworkInterfaceType.Tunnel ||
                nic.NetworkInterfaceType == NetworkInterfaceType.Ppp ||
                Virtual.IsMatch(nic.Name) || Virtual.IsMatch(nic.Description)) continue;
            try
            {
                var stats = nic.GetIPStatistics();
                // Stable across polls. Only the host uses this identifier for deltas.
                rows.Add(new object[] { nic.Id, stats.BytesReceived, stats.BytesSent });
            }
            catch (NetworkInformationException) { } // disconnected during enumeration
        }
        return rows;
    }

    // Each wildcard result is one process on one engine. Add processes on the
    // same physical engine, then take the busiest engine, not a sum across GPUs.
    [StructLayout(LayoutKind.Sequential)]
    struct CounterValue { public uint Status; public double Percent; }
    [StructLayout(LayoutKind.Sequential)]
    struct CounterItem { public IntPtr Name; public CounterValue Value; }

    [DllImport("pdh.dll")] static extern uint PdhOpenQueryW(IntPtr source, IntPtr user, out IntPtr query);
    [DllImport("pdh.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    static extern uint PdhAddEnglishCounterW(IntPtr query, string path, IntPtr user, out IntPtr counter);
    [DllImport("pdh.dll")] static extern uint PdhCollectQueryData(IntPtr query);
    [DllImport("pdh.dll")] static extern uint PdhGetFormattedCounterArrayW(IntPtr counter,
        uint format, ref uint bytes, out uint count, IntPtr items);
    [DllImport("pdh.dll")] static extern uint PdhCloseQuery(IntPtr query);

    const uint DoubleFormat = 0x200, MoreData = 0x800007d2;
    static readonly int ItemSize = Marshal.SizeOf(typeof(CounterItem));

    static int? Gpu(IntPtr query, IntPtr counter)
    {
        if (counter == IntPtr.Zero || PdhCollectQueryData(query) != 0) return null;
        uint bytes = 0, count;
        if (PdhGetFormattedCounterArrayW(counter, DoubleFormat, ref bytes, out count, IntPtr.Zero) != MoreData
            || bytes == 0 || bytes > 16 * 1024 * 1024) return null;
        int allocation = (int)bytes;
        var buffer = Marshal.AllocHGlobal(allocation);
        try
        {
            // The first measurement has no previous sample. An invalid result
            // must not be indistinguishable from a working, idle GPU.
            if (PdhGetFormattedCounterArrayW(counter, DoubleFormat, ref bytes, out count, buffer) != 0
                || count > allocation / ItemSize) return null;
            var engines = new Dictionary<string, double>(StringComparer.OrdinalIgnoreCase);
            double peak = 0;
            for (int i = 0; i < count; ++i)
            {
                var item = (CounterItem)Marshal.PtrToStructure(IntPtr.Add(buffer, i * ItemSize), typeof(CounterItem));
                double percent = item.Value.Percent;
                if (item.Value.Status > 1 || !(percent >= 0 && percent <= 100) || item.Name == IntPtr.Zero) continue;
                string name = Marshal.PtrToStringUni(item.Name);
                int start = name.IndexOf("luid_", StringComparison.OrdinalIgnoreCase);
                int end = name.IndexOf("_engtype_", StringComparison.OrdinalIgnoreCase);
                if (start < 0 || end <= start) continue;
                string engine = name.Substring(start, end - start);
                double previous;
                engines.TryGetValue(engine, out previous);
                engines[engine] = previous + percent;
                peak = Math.Max(peak, previous + percent);
            }
            if (engines.Count == 0) return null;
            return (int)Math.Round(Math.Min(100, peak), MidpointRounding.AwayFromZero);
        }
        finally { Marshal.FreeHGlobal(buffer); }
    }

    public static void Run()
    {
        var json = new JavaScriptSerializer();
        var clock = Stopwatch.StartNew();
        IntPtr query = IntPtr.Zero, counter = IntPtr.Zero;
        try
        {
            try
            {
                if (PdhOpenQueryW(IntPtr.Zero, IntPtr.Zero, out query) == 0 &&
                    PdhAddEnglishCounterW(query, @"\GPU Engine(*)\Utilization Percentage", IntPtr.Zero, out counter) != 0)
                    counter = IntPtr.Zero;
            }
            catch (Exception) { counter = IntPtr.Zero; }

            // Only read on request. Closing the host's pipe also ends the helper.
            long last = -1;
            while (Console.ReadLine() == "sample")
            {
                int? gpu = null;
                int[] battery = null;
                List<object> net = null;
                try { gpu = Gpu(query, counter); } catch (Exception) { }
                try { battery = Battery(); } catch (Exception) { }
                try { net = Network(); } catch (Exception) { }
                long time = clock.ElapsedMilliseconds;
                if (last < 0 || time - last >= 10000) gpu = null;
                last = time;
                Console.WriteLine(json.Serialize(new { time, gpu, battery, net }));
            }
        }
        finally { if (query != IntPtr.Zero) PdhCloseQuery(query); }
    }
}
