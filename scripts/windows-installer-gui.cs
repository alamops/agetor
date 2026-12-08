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
    [STAThread]
    private static void Main()
    {
        try
        {
            Run();
        }
        catch (Exception ex)
        {
            Fail("The installer failed:\n" + ex.Message);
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

        string work = Path.Combine(Path.GetTempPath(), "agetor-setup-" + Guid.NewGuid().ToString("N"));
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
                proc.OutputDataReceived += delegate { };
                proc.ErrorDataReceived += delegate { };
                proc.BeginOutputReadLine();
                proc.BeginErrorReadLine();
                proc.WaitForExit();
                if (proc.ExitCode != 0)
                {
                    Fail("The installer exited with code " + proc.ExitCode + ".");
                    return;
                }
            }
        }
        finally
        {
            try { Directory.Delete(work, true); } catch { }
        }

        string local = Environment.GetEnvironmentVariable("LOCALAPPDATA");
        if (string.IsNullOrEmpty(local))
            local = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
        if (string.IsNullOrEmpty(local))
            local = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), "AppData", "Local");
        string launcher = Path.Combine(local, identifier, channel, "app", "bin", "launcher.exe");
        if (!File.Exists(launcher))
        {
            Fail("Agetor installed, but the launcher was not found at:\n" + launcher);
            return;
        }
        // Test seam: lets CI verify the install without opening a window.
        if (Environment.GetEnvironmentVariable("AGETOR_SETUP_NO_LAUNCH") == "1") return;
        var run = new ProcessStartInfo(launcher);
        run.WorkingDirectory = Path.GetDirectoryName(launcher);
        run.UseShellExecute = true;
        Process.Start(run);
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

    private static void Fail(string message)
    {
        try
        {
            string log = Path.Combine(Path.GetTempPath(), "agetor-setup-error-" + DateTime.Now.Ticks + ".log");
            File.WriteAllText(log, message);
            MessageBox.Show(message + "\n\nDetails: " + log, "Agetor setup", MessageBoxButtons.OK, MessageBoxIcon.Error);
        }
        catch { }
        Environment.Exit(1);
    }
}

