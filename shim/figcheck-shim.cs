using System;
using System.Diagnostics;
using System.IO;
using System.Text;

class Program {
    static string Quote(string value) {
        var text = new StringBuilder("\"");
        int backslashes = 0;
        foreach (char c in value) {
            if (c == '\\') {
                backslashes++;
                continue;
            }
            text.Append('\\', c == '"' ? 2 * backslashes + 1 : backslashes);
            text.Append(c);
            backslashes = 0;
        }
        return text.Append('\\', backslashes * 2).Append('"').ToString();
    }

    static int Main(string[] args) {
        var home = Environment.GetEnvironmentVariable("FIGCHECK_HOME");
        if (String.IsNullOrWhiteSpace(home)) {
            var local = Path.GetFullPath(Path.Combine(AppDomain.CurrentDomain.BaseDirectory, ".."));
            home = File.Exists(Path.Combine(local, "src", "cli.ts")) ? local :
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), "projects", "figcheck");
        }
        var cli = Path.Combine(home, "src", "cli.ts");
        if (!File.Exists(cli)) {
            Console.Error.WriteLine("Set FIGCHECK_HOME to the figcheck installation directory.");
            return 2;
        }
        var psi = new ProcessStartInfo("node");
        psi.UseShellExecute = false;
        var quoted = new string[args.Length + 1];
        quoted[0] = Quote(cli);
        for (int i = 0; i < args.Length; i++) {
            quoted[i + 1] = Quote(args[i]);
        }
        psi.Arguments = string.Join(" ", quoted);
        using (var p = Process.Start(psi)) {
            p.WaitForExit();
            return p.ExitCode;
        }
    }
}
