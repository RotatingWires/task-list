using System.Globalization;
using System.Text.Json;
using System.Text.RegularExpressions;

/// <summary>
/// File > Automatic Backups...: on a schedule, saves the same ZIP as Download Backup, under the same name, to a folder on
/// the server, then removes all but the newest few. The same in TaskList, NewsReview, and SpendTracker. The settings and
/// the last result live in data/auto-backup.json, which backups never include, so restoring a backup on another computer
/// does not start writing into this one's folder. A backup missed while the app was stopped runs when it starts again.
/// </summary>
sealed class AutoBackup(string settingsPath, string filePrefix, Func<string, CancellationToken, Task> writeArchive, ILogger logger)
{
    private const int MaxKeep = 1000;
    private static readonly string[] Frequencies = ["hourly", "daily", "weekly"];
    private static readonly JsonSerializerOptions JsonOptions = new(JsonSerializerDefaults.Web) { WriteIndented = true };
    private readonly Regex backupName = new("^" + Regex.Escape(filePrefix) + @"\d{8}-\d{6}\.zip$", RegexOptions.CultureInvariant);
    private readonly SemaphoreSlim running = new(1, 1);
    private readonly Lock fileLock = new();

    /// <summary>The ZIP name Download Backup and automatic backups share, such as tasklist-backup-20261127-161313.zip.</summary>
    public static string FileName(string filePrefix) => $"{filePrefix}{DateTime.Now.ToString("yyyyMMdd-HHmmss", CultureInfo.InvariantCulture)}.zip";

    public void MapEndpoints(RouteGroupBuilder api)
    {
        api.MapGet("/auto-backup", () => Results.Ok(View(Load())));
        api.MapPut("/auto-backup", (AutoBackupRequest request) =>
        {
            try { return Results.Ok(View(Save(request))); }
            catch (AutoBackupException error) { return Results.BadRequest(new { error = error.Message }); }
        });
        api.MapPost("/auto-backup/run", async (CancellationToken cancellationToken) =>
        {
            var state = await BackUp(requireEnabled: false, cancellationToken);
            return state.LastError is { } error && state.LastSuccessAt != state.LastAttemptAt
                ? Results.Json(new { error }, statusCode: StatusCodes.Status500InternalServerError)
                : Results.Ok(View(state));
        });
    }

    /// <summary>Checks twice a minute whether a backup is due, until the app stops.</summary>
    public async Task RunSchedule(CancellationToken stopping)
    {
        logger.LogInformation("Automatic backups: {Schedule}.", Describe(Load()));
        while (!stopping.IsCancellationRequested)
        {
            try
            {
                var state = Load();
                if (state.Enabled && NextRun(state) <= DateTimeOffset.Now) await BackUp(requireEnabled: true, stopping);
                await Task.Delay(TimeSpan.FromSeconds(30), stopping);
            }
            catch (OperationCanceledException) when (stopping.IsCancellationRequested) { break; }
            catch (Exception error)
            {
                logger.LogError(error, "Automatic backup scheduling failed.");
                try { await Task.Delay(TimeSpan.FromSeconds(30), stopping); }
                catch (OperationCanceledException) { break; }
            }
        }
    }

    private async Task<AutoBackupState> BackUp(bool requireEnabled, CancellationToken cancellationToken)
    {
        await running.WaitAsync(cancellationToken);
        try
        {
            var state = Load();
            // Settings may have changed while this run waited for an earlier one.
            if (requireEnabled && (!state.Enabled || NextRun(state) > DateTimeOffset.Now)) return state;
            if (state.Folder.Length == 0) return Record(state with { LastAttemptAt = DateTimeOffset.Now, LastError = "Choose a backup folder first." });

            var attemptedAt = DateTimeOffset.Now;
            var path = Path.Combine(state.Folder, FileName(filePrefix));
            var partialPath = path + ".partial";
            try
            {
                Directory.CreateDirectory(state.Folder);
                // Written under a temporary name first, so the folder never holds a half-written backup under a real name.
                try
                {
                    await writeArchive(partialPath, cancellationToken);
                    File.Move(partialPath, path, overwrite: true);
                }
                finally { File.Delete(partialPath); }
            }
            catch (Exception error) when (error is not OperationCanceledException)
            {
                logger.LogError(error, "Automatic backup to {Folder} failed.", state.Folder);
                return Record(state with { LastAttemptAt = attemptedAt, LastError = $"Could not save a backup in {state.Folder}: {error.Message}" });
            }
            logger.LogInformation("Automatic backup saved {Path}.", path);
            return Record(state with
            {
                LastAttemptAt = attemptedAt, LastSuccessAt = attemptedAt, LastFile = Path.GetFileName(path), LastError = RemoveOldBackups(state)
            });
        }
        finally { running.Release(); }
    }

    /// <summary>Deletes all but the newest <see cref="AutoBackupState.Keep"/> backups; other files in the folder are never touched.</summary>
    private string? RemoveOldBackups(AutoBackupState state)
    {
        if (state.Keep == 0) return null;
        try
        {
            var old = new DirectoryInfo(state.Folder).EnumerateFiles()
                .Where(file => backupName.IsMatch(file.Name))
                .OrderByDescending(file => file.Name, StringComparer.Ordinal)
                .Skip(state.Keep);
            foreach (var file in old)
            {
                file.Delete();
                logger.LogInformation("Automatic backups removed the older {File}.", file.Name);
            }
            return null;
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException)
        {
            logger.LogWarning(error, "Automatic backups could not remove older backups in {Folder}.", state.Folder);
            return $"The backup was saved, but older backups could not be removed: {error.Message}";
        }
    }

    private AutoBackupState Save(AutoBackupRequest request)
    {
        if (request.Enabled is not { } enabled || request.Frequency is not { } frequency || request.Time is not { } time ||
            request.Day is not { } day || request.Folder is null || request.Keep is not { } keep)
            throw new AutoBackupException("Send every automatic backup setting.");
        if (!Frequencies.Contains(frequency)) throw new AutoBackupException("Choose every hour, every day, or every week.");
        if (!TryParseTime(time, out _)) throw new AutoBackupException("Enter the time as HH:MM, such as 02:30.");
        if (day is < 0 or > 6) throw new AutoBackupException("Choose a day of the week.");
        if (keep is < 0 or > MaxKeep) throw new AutoBackupException($"Keep between 0 and {MaxKeep} backups (0 keeps all of them).");
        var folder = request.Folder.Trim();
        if (folder.Length > 1000) throw new AutoBackupException("The folder path is too long.");
        if (folder.Length == 0 && enabled) throw new AutoBackupException("Enter the folder on the server to save backups in.");
        if (folder.Length > 0)
        {
            if (!Path.IsPathFullyQualified(folder))
                throw new AutoBackupException(@"Enter the folder's full path on the server, such as D:\Backups or /srv/backups.");
            folder = Path.GetFullPath(folder);
            CheckWritable(folder);
        }
        lock (fileLock)
        {
            var state = Load() with
            {
                Enabled = enabled, Frequency = frequency, Time = time, Day = day, Folder = folder, Keep = keep, SavedAt = DateTimeOffset.Now
            };
            Write(state);
            logger.LogInformation("Automatic backups: {Schedule}.", Describe(state));
            return state;
        }
    }

    /// <summary>Saving fails now, with a reason, rather than at 2 a.m. without one.</summary>
    private static void CheckWritable(string folder)
    {
        var probe = Path.Combine(folder, $".write-test-{Guid.NewGuid():N}");
        try
        {
            Directory.CreateDirectory(folder);
            File.WriteAllBytes(probe, []);
            File.Delete(probe);
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException or NotSupportedException)
        {
            throw new AutoBackupException($"The server cannot write to {folder}: {error.Message}");
        }
    }

    private AutoBackupState Record(AutoBackupState result)
    {
        lock (fileLock)
        {
            // Keep any settings saved while the backup ran; only the result fields come from this run.
            var state = Load() with
            {
                LastAttemptAt = result.LastAttemptAt, LastSuccessAt = result.LastSuccessAt, LastFile = result.LastFile, LastError = result.LastError
            };
            Write(state);
            return state;
        }
    }

    private AutoBackupState Load()
    {
        lock (fileLock)
        {
            if (!File.Exists(settingsPath)) return new();
            try { return JsonSerializer.Deserialize<AutoBackupState>(File.ReadAllText(settingsPath), JsonOptions) ?? new(); }
            catch (JsonException error)
            {
                logger.LogError(error, "{File} is damaged, so automatic backups are off until they are saved again.", Path.GetFileName(settingsPath));
                return new() { LastError = $"{Path.GetFileName(settingsPath)} is damaged. Save these settings again to turn automatic backups back on." };
            }
        }
    }

    private void Write(AutoBackupState state)
    {
        var temporaryPath = settingsPath + ".tmp";
        var options = new FileStreamOptions { Mode = FileMode.Create, Access = FileAccess.Write };
        if (!OperatingSystem.IsWindows()) options.UnixCreateMode = UnixFileMode.UserRead | UnixFileMode.UserWrite;
        using (var stream = new FileStream(temporaryPath, options))
        {
            JsonSerializer.Serialize(stream, state, JsonOptions);
            stream.Flush(flushToDisk: true);
        }
        File.Move(temporaryPath, settingsPath, overwrite: true);
    }

    /// <summary>
    /// The first scheduled time after the later of the last attempt and the last settings change, in the server's time
    /// zone. When that is already past, a backup is due.
    /// </summary>
    private static DateTimeOffset NextRun(AutoBackupState state)
    {
        var after = new[] { state.LastAttemptAt, state.SavedAt }.Max() ?? DateTimeOffset.Now;
        var local = after.LocalDateTime;
        TryParseTime(state.Time, out var time);
        DateTime next;
        if (state.Frequency == "hourly")
        {
            next = local.Date.AddHours(local.Hour).AddMinutes(time.Minutes);
            if (next <= local) next = next.AddHours(1);
        }
        else
        {
            next = local.Date + time;
            if (state.Frequency == "weekly") next = next.AddDays((state.Day - (int)local.DayOfWeek + 7) % 7);
            if (next <= local) next = next.AddDays(state.Frequency == "weekly" ? 7 : 1);
        }
        return new DateTimeOffset(DateTime.SpecifyKind(next, DateTimeKind.Local));
    }

    private static bool TryParseTime(string text, out TimeSpan time) =>
        TimeSpan.TryParseExact(text, @"hh\:mm", CultureInfo.InvariantCulture, out time) && time < TimeSpan.FromDays(1);

    private static string Describe(AutoBackupState state)
    {
        if (!state.Enabled) return "off";
        var when = state.Frequency switch
        {
            "hourly" => $"every hour at :{state.Time[3..]}",
            "weekly" => $"every {(DayOfWeek)state.Day} at {state.Time}",
            _ => $"every day at {state.Time}"
        };
        return $"{when} to {state.Folder}, keeping {(state.Keep == 0 ? "all" : $"the newest {state.Keep}")}; next {NextRun(state):yyyy-MM-dd HH:mm}";
    }

    private static object View(AutoBackupState state) => new
    {
        state.Enabled, state.Frequency, state.Time, state.Day, state.Folder, state.Keep,
        state.LastAttemptAt, state.LastSuccessAt, state.LastFile, state.LastError,
        NextRunAt = state.Enabled ? NextRun(state) : (DateTimeOffset?)null,
        TimeZone = TimeZoneInfo.Local.StandardName
    };

    private sealed class AutoBackupException(string message) : Exception(message);
}

/// <summary>Day is 0 for Sunday through 6 for Saturday; Keep is 0 to keep every backup.</summary>
sealed record AutoBackupState(
    bool Enabled = false, string Frequency = "daily", string Time = "02:00", int Day = 0, string Folder = "", int Keep = 30,
    DateTimeOffset? SavedAt = null, DateTimeOffset? LastAttemptAt = null, DateTimeOffset? LastSuccessAt = null,
    string? LastFile = null, string? LastError = null);

record AutoBackupRequest(bool? Enabled, string? Frequency, string? Time, int? Day, string? Folder, int? Keep);
