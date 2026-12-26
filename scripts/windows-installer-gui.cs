// GUI wrapper for Electrobun's Windows self-extractor.
//
// Electrobun's extractor is a console-subsystem Bun binary: double-clicking it
// opens a terminal, and it exits after installing without launching the app.
// This wrapper is compiled with /target:winexe (no console). It runs the real
// extractor in a hidden temp directory, then starts the installed GUI launcher.
//
// Layout produced by scripts/build-windows.ts:
//   Agetor-Setup.exe                      <- this wrapper
//   .installer/Agetor-Setup-console.exe   <- the real extractor
//   .installer/Agetor-Setup.tar.zst
//   .installer/Agetor-Setup.metadata.json
using System;
using System.Diagnostics;
using System.IO;
using System.Reflection;
using System.Text;
using System.Text.RegularExpressions;
using System.Windows.Forms;

internal static class Installer
{
    // The extractor prints its progress (and the exact failing path) to stdout.
    // Keep a bounded copy so a failure can report the real cause instead of
    // "exited with code 1" (a security product's AccessDenied used to vanish).
    private static readonly StringBuilder installerOutput = new StringBuilder();
    private static readonly object outputLock = new object();
    private const int MaxOutputChars = 1024 * 1024;

    [STAThread]
    private static void Main()
    {
        try
        {
            Run();
        }
        catch (Exception ex)
        {
            Fail("The installer failed:\n" + ex.Message, CapturedOutput());
        }
    }

    private static void Run()
    {
        string here = Path.GetDirectoryName(Application.ExecutablePath);
        string metaPath = Path.Combine(here, ".installer", "Agetor-Setup.metadata.json");
        string inner = Path.Combine(here, ".installer", "Agetor-Setup-console.exe");
        string archive = Path.Combine(here, ".installer", "Agetor-Setup.tar.zst");

        // The single-file `Agetor.exe` embeds the inner extractor, archive and
        // metadata. The zip's `Agetor-Setup.exe` wrapper has them beside it.
        byte[] embeddedInner = ReadResource("InstallerInner");
        byte[] embeddedArchive = ReadResource("InstallerArchive");
        byte[] embeddedMeta = ReadResource("InstallerMetadata");
        bool portable = embeddedInner != null && embeddedArchive != null;

        if (!portable && (!File.Exists(metaPath) || !File.Exists(inner) || !File.Exists(archive)))
        {
            Fail("The installer is incomplete: missing .installer/Agetor-Setup-console.exe or the archive.");
            return;
        }

        string json = embeddedMeta != null ? Encoding.UTF8.GetString(embeddedMeta) : File.ReadAllText(metaPath);
        string identifier = Match(json, "identifier");
        string channel = Match(json, "channel");
        if (identifier.Length == 0 || channel.Length == 0)
        {
            Fail("The installer metadata is missing identifier/channel.");
            return;
        }

        string local = LocalAppData();
        string work = Path.Combine(Path.GetTempPath(), "agetor-setup-" + Guid.NewGuid().ToString("N"));
        int exitCode = 0;
        try
        {
            Directory.CreateDirectory(Path.Combine(work, ".installer"));
            if (portable)
            {
                File.WriteAllBytes(Path.Combine(work, "Agetor-Setup.exe"), embeddedInner);
                File.WriteAllBytes(Path.Combine(work, ".installer", "Agetor-Setup.tar.zst"), embeddedArchive);
                File.WriteAllBytes(
                    Path.Combine(work, ".installer", "Agetor-Setup.metadata.json"),
                    embeddedMeta ?? Encoding.UTF8.GetBytes(json));
            }
            else
            {
                File.Copy(inner, Path.Combine(work, "Agetor-Setup.exe"));
                File.Copy(archive, Path.Combine(work, ".installer", "Agetor-Setup.tar.zst"));
                File.Copy(metaPath, Path.Combine(work, ".installer", "Agetor-Setup.metadata.json"));
            }

            var start = new ProcessStartInfo(Path.Combine(work, "Agetor-Setup.exe"));
            start.WorkingDirectory = work;
            start.UseShellExecute = false;
            start.CreateNoWindow = true;
            start.RedirectStandardOutput = true;
            start.RedirectStandardError = true;
            using (Process proc = Process.Start(start))
            {
                if (proc == null)
                {
                    Fail("Could not start the installer.");
                    return;
                }
                proc.OutputDataReceived += CaptureOutput;
                proc.ErrorDataReceived += CaptureOutput;
                proc.BeginOutputReadLine();
                proc.BeginErrorReadLine();
                proc.WaitForExit();
                exitCode = proc.ExitCode;
            }
        }
        finally
        {
            try { Directory.Delete(work, true); } catch { }
        }

        if (exitCode != 0)
        {
            FailInstaller(exitCode, local, identifier, channel);
            return;
        }

        string appRoot = Path.Combine(local, identifier, channel, "app");
        string launcher = Path.Combine(appRoot, "bin", "launcher.exe");
        string appIndex = Path.Combine(appRoot, "Resources", "app", "bun", "index.js");
        if (!File.Exists(launcher) || !File.Exists(appIndex))
        {
            Fail(
                "Agetor installed, but its app bundle is incomplete:\n"
                + (!File.Exists(launcher) ? launcher : appIndex)
                + "\n\nA security product (antivirus/EDR) may have quarantined the app files."
                + " Add this folder to its exceptions, then run the installer again:\n"
                + Path.Combine(local, identifier, channel));
            return;
        }
        // The extractor points its two shortcuts at launcher.exe's icon, which
        // does not exist. An in-app update never runs this installer, so the app
        // repairs older ones itself (src/bun/windows-shortcuts.ts).
        FixShortcutIcons(appRoot, launcher, Match(json, "name"));

        // Test seam: lets CI verify the install without opening a window.
        if (Environment.GetEnvironmentVariable("AGETOR_SETUP_NO_LAUNCH") == "1") return;
        var run = new ProcessStartInfo(launcher);
        run.WorkingDirectory = Path.GetDirectoryName(launcher);
        run.UseShellExecute = true;
        Process.Start(run);
    }

    private static void FixShortcutIcons(string appRoot, string launcher, string appName)
    {
        string icon = Path.Combine(appRoot, "Resources", "app.ico");
        if (appName.Length == 0 || !File.Exists(icon)) return;
        // The extractor writes to %USERPROFILE%\Desktop, also when the desktop is redirected.
        string[] folders =
        {
            Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), "Desktop"),
            Environment.GetFolderPath(Environment.SpecialFolder.Programs),
        };
        foreach (string folder in folders)
        {
            try { FixShortcutIcon(Path.Combine(folder, appName + ".lnk"), launcher, icon); }
            catch { } // an icon is never worth a failed install
        }
    }

    private static void FixShortcutIcon(string file, string launcher, string icon)
    {
        if (!File.Exists(file)) return;
        Type shellType = Type.GetTypeFromProgID("WScript.Shell");
        if (shellType == null) return;
        object shell = Activator.CreateInstance(shellType);
        object shortcut = shellType.InvokeMember(
            "CreateShortcut", BindingFlags.InvokeMethod, null, shell, new object[] { file });
        Type type = shortcut.GetType();
        string target = (string)type.InvokeMember("TargetPath", BindingFlags.GetProperty, null, shortcut, null);
        if (!string.Equals(target, launcher, StringComparison.OrdinalIgnoreCase)) return;
        type.InvokeMember("IconLocation", BindingFlags.SetProperty, null, shortcut, new object[] { icon + ",0" });
        type.InvokeMember("Save", BindingFlags.InvokeMethod, null, shortcut, null);
    }

    private static byte[] ReadResource(string name)
    {
        using (Stream stream = Assembly.GetExecutingAssembly().GetManifestResourceStream(name))
        {
            if (stream == null) return null;
            using (var memory = new MemoryStream())
            {
                stream.CopyTo(memory);
                return memory.ToArray();
            }
        }
    }

    private static string Match(string json, string key)
    {
        Match found = Regex.Match(json, "\"" + key + "\"\\s*:\\s*\"([^\"]+)\"");
        return found.Success ? found.Groups[1].Value : "";
    }

    private static void CaptureOutput(object sender, DataReceivedEventArgs e)
    {
        if (e.Data == null) return;
        lock (outputLock)
        {
            if (installerOutput.Length < MaxOutputChars) installerOutput.AppendLine(e.Data);
        }
    }

    private static string CapturedOutput()
    {
        lock (outputLock) { return installerOutput.ToString(); }
    }

    private static string LocalAppData()
    {
        string local = Environment.GetEnvironmentVariable("LOCALAPPDATA");
        if (string.IsNullOrEmpty(local))
            local = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
        if (string.IsNullOrEmpty(local))
            local = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), "AppData", "Local");
        return local;
    }

    // A failure from the extractor. Its output names the exact file it could
    // not create; an AccessDenied there is almost always antivirus/EDR (for
    // example Bitdefender's Advanced Threat Defense quarantining the app's JS),
    // so point the user at the folder to exclude instead of a bare exit code.
    private static void FailInstaller(int code, string local, string identifier, string channel)
    {
        string root = Path.Combine(local, identifier, channel);
        string output = CapturedOutput();
        string message;
        Match denied = Regex.Match(output, @"Failed to create file '([^']+)': error\.AccessDenied");
        if (denied.Success || output.IndexOf("AccessDenied", StringComparison.OrdinalIgnoreCase) >= 0)
        {
            string file = denied.Success ? denied.Groups[1].Value : "the Agetor app files";
            message =
                "A security product (antivirus/EDR) blocked the installer from writing:\n"
                + file
                + "\n\nAdd this folder to its exceptions, then run the installer again:\n"
                + root;
        }
        else
        {
            message = "The installer exited with code " + code.ToString() + ".";
            string tail = Tail(output, 1400);
            if (tail.Length > 0) message += "\n\n" + tail;
        }
        Fail(message, output);
    }

    private static string Tail(string text, int max)
    {
        if (text.Length <= max) return text;
        return "..." + text.Substring(text.Length - max);
    }

    private static void Fail(string message)
    {
        Fail(message, "");
    }

    private static void Fail(string message, string details)
    {
        try
        {
            string log = Path.Combine(Path.GetTempPath(), "agetor-setup-error-" + DateTime.Now.Ticks + ".log");
            string body = message;
            if (!string.IsNullOrEmpty(details)) body += "\n\n--- extractor output ---\n" + details;
            File.WriteAllText(log, body, Encoding.UTF8);
            MessageBox.Show(message + "\n\nDetails: " + log, "Agetor setup", MessageBoxButtons.OK, MessageBoxIcon.Error);
        }
        catch { }
        Environment.Exit(1);
    }
}

