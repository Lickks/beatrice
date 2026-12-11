using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.IO.Compression;
using System.Linq;
using System.Reflection;
using System.Text;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using System.Windows.Forms;

[assembly: AssemblyTitle("Beatrice 换机助手")]
[assembly: AssemblyProduct("Beatrice 换机助手")]

internal sealed class MigrationWizard : Form
{
    private const string AppTitle = "Beatrice 换机助手";
    private readonly Button oldComputer = new Button();
    private readonly Button newComputer = new Button();
    private readonly Button openBeatrice = new Button();
    private readonly Button openDesktop = new Button();
    private readonly ProgressBar progress = new ProgressBar();
    private readonly Label status = new Label();
    private readonly string desktop = Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory);
    private string runtimeDirectory;
    private string beatricePath;
    private bool busy;

    internal sealed class Profile
    {
        public string dbFile { get; set; }
        public string label { get; set; }
        public override string ToString() { return label; }
    }

    [STAThread]
    private static int Main(string[] args)
    {
        Application.EnableVisualStyles();
        Application.SetCompatibleTextRenderingDefault(false);
        using (var wizard = new MigrationWizard())
        {
            // Validate the actual shipped resource and runtime without touching Beatrice.
            if (args.Length == 1 && args[0] == "--self-test")
            {
                try
                {
                    wizard.ExtractRuntime();
                    var listed = wizard.RunWorker("profiles", null, null, wizard.runtimeDirectory);
                    return new JavaScriptSerializer().Deserialize<Profile[]>(listed) == null ? 1 : 0;
                }
                catch { return 1; }
            }
            Application.Run(wizard);
        }
        return 0;
    }

    private MigrationWizard()
    {
        Text = AppTitle;
        StartPosition = FormStartPosition.CenterScreen;
        AutoScaleMode = AutoScaleMode.Dpi;
        ClientSize = new Size(560, 306);
        MinimumSize = new Size(480, 330);
        Font = new Font("Microsoft YaHei UI", 10F);
        MaximizeBox = false;

        var layout = new TableLayoutPanel {
            Dock = DockStyle.Fill, ColumnCount = 1, RowCount = 6, Padding = new Padding(22, 16, 22, 14)
        };
        layout.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100));
        layout.RowStyles.Add(new RowStyle(SizeType.AutoSize));
        layout.RowStyles.Add(new RowStyle(SizeType.AutoSize));
        layout.RowStyles.Add(new RowStyle(SizeType.AutoSize));
        layout.RowStyles.Add(new RowStyle(SizeType.AutoSize));
        layout.RowStyles.Add(new RowStyle(SizeType.Percent, 100));
        layout.RowStyles.Add(new RowStyle(SizeType.AutoSize));

        layout.Controls.Add(new Label {
            Text = "把个人会话搬到新电脑", AutoSize = true,
            Font = new Font(Font.FontFamily, 18F, FontStyle.Bold), Margin = new Padding(0, 0, 0, 12)
        });
        ConfigureButton(oldComputer, "这是旧电脑　·　导出会话");
        ConfigureButton(newComputer, "这是新电脑　·　导入会话");
        oldComputer.Click += async (sender, args) => await Migrate(false);
        newComputer.Click += async (sender, args) => await Migrate(true);
        layout.Controls.Add(oldComputer);
        layout.Controls.Add(newComputer);

        progress.Dock = DockStyle.Top;
        progress.Height = 5;
        progress.Margin = new Padding(0, 6, 0, 4);
        progress.Style = ProgressBarStyle.Marquee;
        progress.Visible = false;
        layout.Controls.Add(progress);

        status.Dock = DockStyle.Fill;
        status.Padding = new Padding(0, 8, 0, 0);
        status.Text = "选一下你正在用的是哪台电脑。";
        layout.Controls.Add(status);

        var actions = new FlowLayoutPanel { Dock = DockStyle.Top, AutoSize = true, Margin = new Padding(0) };
        openBeatrice.Text = "打开 Beatrice";
        openBeatrice.AutoSize = true;
        openBeatrice.Click += (sender, args) => OpenBeatrice();
        openDesktop.Text = "查看桌面";
        openDesktop.AutoSize = true;
        openDesktop.Visible = false;
        openDesktop.Click += (sender, args) => Process.Start("explorer.exe", Quote(desktop));
        actions.Controls.Add(openBeatrice);
        actions.Controls.Add(openDesktop);
        layout.Controls.Add(actions);
        Controls.Add(layout);
        FormClosing += (sender, args) => { if (busy) args.Cancel = true; };
    }

    private static void ConfigureButton(Button button, string text)
    {
        button.Text = text;
        button.TextAlign = ContentAlignment.MiddleLeft;
        button.Padding = new Padding(10, 0, 0, 0);
        button.Dock = DockStyle.Top;
        button.Height = 44;
        button.Margin = new Padding(0, 0, 0, 7);
    }

    private async Task Migrate(bool importing)
    {
        string package = null;
        if (importing)
        {
            using (var chooser = new OpenFileDialog {
                Title = "选择旧电脑导出的迁移包",
                Filter = "Beatrice 迁移包 (*.beatrice-migration)|*.beatrice-migration",
                InitialDirectory = desktop, CheckFileExists = true
            })
            {
                if (chooser.ShowDialog(this) != DialogResult.OK) return;
                package = chooser.FileName;
            }
        }

        SetBusy(true, "正在检查本机的 Beatrice 数据…");
        try
        {
            var profiles = await Task.Run(() => {
                ExtractRuntime();
                var listed = RunWorker("profiles", package, null, desktop);
                return new JavaScriptSerializer().Deserialize<Profile[]>(listed);
            });
            if (profiles.Length == 0)
            {
                status.Text = "请打开 Beatrice，用原服务的同一账号登录，并进入一次个人工作台。";
                MessageBox.Show(this, status.Text, AppTitle, MessageBoxButtons.OK, MessageBoxIcon.Information);
                return;
            }
            var profile = SelectProfile(profiles);
            if (profile == null)
            {
                status.Text = "请选择要操作的账号后再继续。";
                return;
            }
            if (!await CloseBeatrice(importing)) return;

            SetBusy(true, importing ? "正在备份并导入。请等到提示完成后再打开 Beatrice…" : "正在导出会话和附件…");
            string result = await Task.Run(() => RunWorker(importing ? "import" : "export", package, profile.dbFile, desktop));
            var headline = result.Split(new[] { '\r', '\n' }, StringSplitOptions.RemoveEmptyEntries).FirstOrDefault();
            status.Text = importing
                ? headline + "\r\n点击「打开 Beatrice」查看旧会话。"
                : headline + "\r\n迁移包已放到桌面，请把它复制到新电脑。";
            openDesktop.Visible = !importing;
        }
        catch (Exception error)
        {
            status.Text = "迁移没有完成。请保留旧电脑的数据，再按提示重试。";
            var message = error.Message.Any(ch => ch >= '\u4e00' && ch <= '\u9fff')
                ? error.Message : "请检查迁移包和桌面文件夹是否可读写，再重新打开助手。";
            MessageBox.Show(this, message, AppTitle, MessageBoxButtons.OK, MessageBoxIcon.Warning);
        }
        finally
        {
            SetBusy(false, null);
        }
    }

    private Profile SelectProfile(Profile[] profiles)
    {
        if (profiles.Length == 1) return profiles[0];
        using (var dialog = new Form {
            Text = "选择要迁移的账号", StartPosition = FormStartPosition.CenterParent,
            ClientSize = new Size(560, 224), FormBorderStyle = FormBorderStyle.FixedDialog,
            MinimizeBox = false, MaximizeBox = false, Font = Font
        })
        using (var list = new ListBox { Dock = DockStyle.Fill, IntegralHeight = false })
        using (var confirm = new Button { Text = "继续", Dock = DockStyle.Bottom, Height = 36, Enabled = false })
        {
            list.Items.AddRange(profiles);
            list.SelectedIndexChanged += (sender, args) => confirm.Enabled = list.SelectedIndex >= 0;
            confirm.Click += (sender, args) => dialog.DialogResult = DialogResult.OK;
            dialog.Controls.Add(list);
            dialog.Controls.Add(confirm);
            dialog.AcceptButton = confirm;
            return dialog.ShowDialog(this) == DialogResult.OK ? list.SelectedItem as Profile : null;
        }
    }

    private async Task<bool> CloseBeatrice(bool importing)
    {
        var clients = Process.GetProcessesByName("Beatrice");
        try
        {
            var windows = clients.Where(client => client.MainWindowHandle != IntPtr.Zero).ToArray();
            if (clients.Length == 0) return true;
            if (windows.Length > 0)
            {
                var action = importing ? "导入" : "导出";
                if (MessageBox.Show(this, "Beatrice 正在运行。是否先关闭 Beatrice，再" + action + "？",
                    AppTitle, MessageBoxButtons.YesNo, MessageBoxIcon.Question, MessageBoxDefaultButton.Button2)
                    != DialogResult.Yes)
                {
                    status.Text = "等 Beatrice 空闲后，再回来继续迁移。";
                    return false;
                }
                foreach (var client in windows)
                {
                    try
                    {
                        beatricePath = client.MainModule.FileName;
                        client.CloseMainWindow();
                    }
                    catch (InvalidOperationException) { }
                    catch (System.ComponentModel.Win32Exception) { }
                }
                for (int attempt = 0; attempt < 12; attempt++)
                {
                    await Task.Delay(250);
                    if (clients.All(client => client.HasExited)) return true;
                }
            }
            status.Text = "请从右下角托盘右键 Beatrice，点「退出」，然后回到这里重试。";
            MessageBox.Show(this, status.Text, AppTitle, MessageBoxButtons.OK, MessageBoxIcon.Information);
            return false;
        }
        finally
        {
            foreach (var client in clients) client.Dispose();
        }
    }

    private void SetBusy(bool value, string text)
    {
        busy = value;
        oldComputer.Enabled = newComputer.Enabled = openBeatrice.Enabled = openDesktop.Enabled = !value;
        progress.Visible = value;
        if (text != null) status.Text = text;
    }

    private void OpenBeatrice()
    {
        try
        {
            if (String.IsNullOrEmpty(beatricePath) || !File.Exists(beatricePath))
            {
                var startMenus = new[] { Environment.SpecialFolder.Programs, Environment.SpecialFolder.CommonPrograms };
                beatricePath = startMenus.Select(Environment.GetFolderPath)
                    .Where(dir => !String.IsNullOrEmpty(dir))
                    .SelectMany(dir => new[] { Path.Combine(dir, "Beatrice.lnk"), Path.Combine(dir, "Beatrice", "Beatrice.lnk") })
                    .FirstOrDefault(File.Exists);
            }
            if (beatricePath == null)
            {
                status.Text = "请在 Windows 开始菜单搜索并打开 Beatrice。";
                return;
            }
            Process.Start(new ProcessStartInfo(beatricePath) { UseShellExecute = true });
        }
        catch
        {
            status.Text = "无法自动打开 Beatrice。请从 Windows 开始菜单打开。";
        }
    }

    private void ExtractRuntime()
    {
        if (runtimeDirectory != null) return;
        var folder = Path.Combine(Path.GetTempPath(), "Beatrice-Migration-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(folder);
        runtimeDirectory = folder;
        try
        {
            using (var stream = Assembly.GetExecutingAssembly().GetManifestResourceStream("MigrationRuntime.zip"))
            using (var archive = new ZipArchive(stream, ZipArchiveMode.Read))
            {
                foreach (var name in new[] { "node.exe", "migration.mjs", "LICENSE" })
                {
                    archive.GetEntry(name).ExtractToFile(Path.Combine(folder, name));
                }
            }
        }
        catch
        {
            DeleteRuntime();
            throw new IOException("无法解压工具运行文件。请确认系统临时目录可写，再重新打开助手。");
        }
    }

    private string RunWorker(string mode, string package, string database, string directory)
    {
        var info = new ProcessStartInfo {
            FileName = Path.Combine(runtimeDirectory, "node.exe"),
            Arguments = "--disable-warning=ExperimentalWarning " + Quote(Path.Combine(runtimeDirectory, "migration.mjs"))
                + " " + mode + (package == null ? "" : " " + Quote(package)),
            WorkingDirectory = directory, UseShellExecute = false, CreateNoWindow = true,
            RedirectStandardInput = true, RedirectStandardOutput = true, RedirectStandardError = true,
            StandardOutputEncoding = Encoding.UTF8, StandardErrorEncoding = Encoding.UTF8
        };
        info.EnvironmentVariables.Remove("NODE_OPTIONS");
        info.EnvironmentVariables.Remove("BEATRICE_MIGRATION_PROFILE");
        if (database != null) info.EnvironmentVariables["BEATRICE_MIGRATION_PROFILE"] = database;
        using (var worker = Process.Start(info))
        {
            worker.StandardInput.Close();
            var output = worker.StandardOutput.ReadToEndAsync();
            var errors = worker.StandardError.ReadToEndAsync();
            worker.WaitForExit();
            if (worker.ExitCode != 0)
            {
                var message = errors.GetAwaiter().GetResult().Trim();
                throw new IOException(message.StartsWith("操作未完成", StringComparison.Ordinal)
                    ? message : "无法运行迁移程序。请重新打开助手后重试。");
            }
            return output.GetAwaiter().GetResult();
        }
    }

    private static string Quote(string path)
    {
        return "\"" + path + "\"";
    }

    private void DeleteRuntime()
    {
        if (runtimeDirectory == null) return;
        try { Directory.Delete(runtimeDirectory, true); }
        catch (IOException) { }
        catch (UnauthorizedAccessException) { }
        runtimeDirectory = null;
    }

    protected override void Dispose(bool disposing)
    {
        if (disposing) DeleteRuntime();
        base.Dispose(disposing);
    }
}
