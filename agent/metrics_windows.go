package main

import (
	"fmt"
	"net"
	"path/filepath"
	"runtime"
	"sync"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/registry"
)

var (
	kernel32Metrics   = windows.NewLazySystemDLL("kernel32.dll")
	readWindowsTimes  = kernel32Metrics.NewProc("GetSystemTimes")
	readWindowsMemory = kernel32Metrics.NewProc("GlobalMemoryStatusEx")
	cpuSample         struct {
		sync.Mutex
		idle, total uint64
	}
)

func windowsCPUUsage() int {
	cpuSample.Lock()
	defer cpuSample.Unlock()
	var idle, kernel, user uint64
	if ok, _, _ := readWindowsTimes.Call(uintptr(unsafe.Pointer(&idle)), uintptr(unsafe.Pointer(&kernel)), uintptr(unsafe.Pointer(&user))); ok == 0 {
		return 0
	}
	total := kernel + user
	last, prevIdle := cpuSample.total, cpuSample.idle
	cpuSample.total, cpuSample.idle = total, idle
	if last == 0 || total <= last || idle-prevIdle >= total-last {
		return 0
	}
	return usagePercent(total-last-(idle-prevIdle), total-last)
}

func windowsNetwork() (uint64, uint64) {
	interfaces, _ := net.Interfaces()
	var in, out uint64
	for _, iface := range interfaces {
		if iface.Flags&net.FlagLoopback != 0 || iface.Flags&net.FlagUp == 0 {
			continue
		}
		row := windows.MibIfRow2{InterfaceIndex: uint32(iface.Index)}
		if windows.GetIfEntry2Ex(0, &row) == nil {
			in += row.InOctets
			out += row.OutOctets
		}
	}
	return in, out
}

func windowsBootID() string {
	return fmt.Sprintf("windows-%d", time.Now().Add(-windows.DurationSinceBoot()).Unix())
}

func windowsRegistryText(key, value string) string {
	k, err := registry.OpenKey(registry.LOCAL_MACHINE, key, registry.QUERY_VALUE)
	if err != nil {
		return ""
	}
	defer k.Close()
	v, _, _ := k.GetStringValue(value)
	return v
}

func windowsMetrics() map[string]any {
	// MEMORYSTATUSEX contains physical and commit limits, in bytes.
	var mem struct {
		Length, Load                                                             uint32
		Total, Available, Commit, CommitFree, Virtual, VirtualFree, ExtendedFree uint64
	}
	mem.Length = uint32(unsafe.Sizeof(mem))
	readWindowsMemory.Call(uintptr(unsafe.Pointer(&mem)))
	var diskTotal, diskFree uint64
	dir, _ := windows.UTF16PtrFromString(filepath.Dir(activeConfigPath))
	_ = windows.GetDiskFreeSpaceEx(dir, nil, &diskTotal, &diskFree)
	cpu := windowsRegistryText(`HARDWARE\DESCRIPTION\System\CentralProcessor\0`, "ProcessorNameString")
	osName := windowsRegistryText(`SOFTWARE\Microsoft\Windows NT\CurrentVersion`, "ProductName")
	if osName == "" {
		osName = "Windows"
	}
	in, out := windowsNetwork()
	return map[string]any{
		"osInfo":  fmt.Sprintf("%s (build %d, %s)", osName, windows.RtlGetVersion().BuildNumber, runtime.GOARCH),
		"cpuInfo": fmt.Sprintf("%s (%d cores)", cpu, runtime.NumCPU()), "cpuUsage": windowsCPUUsage(),
		"memoryUsage": mem.Load, "memoryTotal": mem.Total, "memoryUsed": mem.Total - mem.Available,
		"networkIn": in, "networkOut": out, "diskUsage": usagePercent(diskTotal-diskFree, diskTotal), "diskTotal": diskTotal, "diskUsed": diskTotal - diskFree,
		"uptime": uptime(),
	}
}
