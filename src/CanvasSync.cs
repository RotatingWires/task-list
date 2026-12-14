using System.Globalization;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;
using Microsoft.Data.Sqlite;
using static Store;

/// <summary>
/// Canvas lists: a list can sync assignments from a Canvas calendar feed (Canvas > Calendar > Calendar Feed), with no
/// Canvas API token. Each assignment becomes a task with a due date, matched to its task by the feed's UID on every
/// sync. A sync never overwrites what the user changed: a title, description, or due date edited in TaskList stays,
/// and priority and status belong to TaskList alone. Professors who reuse a course can leave last year's dates in
/// Canvas, so a date far behind the rest of its course (or before the list's term start) is moved forward in
/// 364-day steps, which keeps its weekday.
///
/// Feed URLs are secrets (anyone with one can read the calendar), so they live in data/canvas-feeds.json, never in
/// the database, backups, logs, or API responses, the way auth.json keeps the password out of backups. Each Canvas
/// list's row names its URL by a random feed key; restoring a backup on another computer keeps the list's settings
/// but asks for the URL again.
/// </summary>
sealed class CanvasSync(string connectionString, string feedsPath, ILogger logger)
{
    private static readonly int[] SyncHourChoices = [1, 6, 24];
    private const int MaxFeedBytes = 10 * 1024 * 1024, MaxUrlLength = 2000, MaxCourseLength = 200, MaxSkippedCourses = 500;
    // A date this far before the median of its course's dates is taken as copied from an earlier year.
    private static readonly TimeSpan StaleBeforeMedian = TimeSpan.FromDays(150);
    private const int MaxYearShifts = 10;
    private static readonly JsonSerializerOptions JsonOptions = new(JsonSerializerDefaults.Web) { WriteIndented = true };
    private static readonly HttpClient Http = CreateHttpClient();
    private readonly SemaphoreSlim syncing = new(1, 1);
    private readonly Lock feedsLock = new();

    public void MapEndpoints(RouteGroupBuilder api)
    {
        api.MapPost("/canvas/courses", async (CanvasCoursesRequest request, CancellationToken cancellationToken) =>
        {
            string url;
            if (!string.IsNullOrWhiteSpace(request.FeedUrl))
            {
                if (ValidateFeedUrl(request.FeedUrl.Trim()) is { } urlError) return Results.BadRequest(new { error = urlError });
                url = request.FeedUrl.Trim();
            }
            else if (request.ListId is { } listId && SavedFeedUrl(listId) is { } saved) url = saved;
            else return Results.BadRequest(new { error = "Enter the calendar feed URL from Canvas." });
            try
            {
                var events = Parse(await Fetch(url, cancellationToken));
                return Results.Ok(new { courses = Courses(events) });
            }
            catch (CanvasFeedException error) { return Results.BadRequest(new { error = error.Message }); }
        });

        api.MapPut("/lists/{id:long}/canvas", async (long id, CanvasSettingsRequest request, CancellationToken cancellationToken) =>
        {
            using (var connection = OpenConnection(connectionString))
                if (GetList(connection, id) is null) return Results.NotFound(new { error = "List not found." });
            if (request.SyncHours is not { } syncHours || !SyncHourChoices.Contains(syncHours))
                return Results.BadRequest(new { error = "Choose to sync every hour, every 6 hours, or every day." });
            var termStart = string.IsNullOrWhiteSpace(request.TermStart) ? null : request.TermStart.Trim();
            if (termStart is not null && !DateOnly.TryParseExact(termStart, "yyyy-MM-dd", CultureInfo.InvariantCulture, DateTimeStyles.None, out _))
                return Results.BadRequest(new { error = "Term start must be a date such as 2027-01-19." });
            var skipped = (request.SkippedCourses ?? []).Select(course => course.Trim()).Where(course => course.Length > 0).Distinct().ToList();
            if (skipped.Count > MaxSkippedCourses || skipped.Any(course => course.Length > MaxCourseLength))
                return Results.BadRequest(new { error = "Too many courses, or a course name that is too long." });

            // A new URL must work before anything is saved, so a mistyped link is caught in the dialog.
            var newUrl = string.IsNullOrWhiteSpace(request.FeedUrl) ? null : request.FeedUrl.Trim();
            string? feedText = null;
            if (newUrl is not null)
            {
                if (ValidateFeedUrl(newUrl) is { } urlError) return Results.BadRequest(new { error = urlError });
                try { feedText = await Fetch(newUrl, cancellationToken); Parse(feedText); }
                catch (CanvasFeedException error) { return Results.BadRequest(new { error = error.Message }); }
            }
            else if (SavedFeedUrl(id) is null)
                return Results.BadRequest(new { error = "Enter the calendar feed URL from Canvas." });

            SaveSettings(id, syncHours, termStart, skipped, newUrl);
            CanvasSyncResult? result = null;
            try { result = await Sync(id, feedText, cancellationToken); }
            catch (CanvasFeedException) { } // Recorded as the list's last error, which the response carries.
            using var reply = OpenConnection(connectionString);
            return Results.Ok(new { canvas = Describe(reply, id), sync = result });
        });

        api.MapDelete("/lists/{id:long}/canvas", (long id) =>
        {
            using var connection = OpenConnection(connectionString);
            var feedKey = Scalar(connection, "SELECT feed_key FROM canvas_lists WHERE list_id = $id;", ("$id", id)) as string;
            if (feedKey is null) return Results.NotFound(new { error = "This list does not sync with Canvas." });
            // The tasks stay as ordinary tasks; only the links and settings go.
            Execute(connection, "DELETE FROM canvas_lists WHERE list_id = $id;", ("$id", id));
            UpdateFeeds(feeds => feeds.Remove(feedKey));
            logger.LogInformation("Canvas sync turned off for list {ListId}.", id);
            return Results.NoContent();
        });

        api.MapPost("/lists/{id:long}/canvas/sync", async (long id, CancellationToken cancellationToken) =>
        {
            using (var connection = OpenConnection(connectionString))
                if (Describe(connection, id) is null) return Results.NotFound(new { error = "This list does not sync with Canvas." });
            try { return Results.Ok(await Sync(id, null, cancellationToken)); }
            catch (CanvasFeedException error) { return Results.Json(new { error = error.Message }, statusCode: StatusCodes.Status502BadGateway); }
        });

        // Edit Task's Use Canvas Date: the task's due date goes back to the one the last sync gave it.
        api.MapPost("/lists/{listId:long}/items/{displayId}/canvas-date", (long listId, string displayId) =>
        {
            if (!IsValidDisplayId(displayId)) return Results.BadRequest(new { error = "Invalid task ID." });
            using var connection = OpenConnection(connectionString);
            var existing = GetItem(connection, listId, displayId);
            if (existing is null) return Results.NotFound();
            if (existing.Canvas is null) return Results.BadRequest(new { error = "Only tasks synced from Canvas have a Canvas date." });
            if (existing.DueAt != existing.Canvas.SyncedDueAt)
                Execute(connection, "UPDATE items SET due_at = $dueAt, updated_at = $updatedAt WHERE universal_id = $uid;",
                    ("$dueAt", existing.Canvas.SyncedDueAt), ("$updatedAt", DateTimeOffset.UtcNow.ToString("O")), ("$uid", existing.UniversalId));
            return Results.Ok(GetItem(connection, listId, displayId));
        });
    }

    /// <summary>Checks every minute for Canvas lists whose sync is due, until the app stops. Archived lists do not sync.</summary>
    public async Task RunSchedule(CancellationToken stopping)
    {
        while (!stopping.IsCancellationRequested)
        {
            try
            {
                PruneFeeds();
                foreach (var listId in DueLists())
                {
                    try { await Sync(listId, null, stopping); }
                    catch (CanvasFeedException) { } // Logged and recorded by Sync.
                }
                await Task.Delay(TimeSpan.FromMinutes(1), stopping);
            }
            catch (OperationCanceledException) when (stopping.IsCancellationRequested) { break; }
            catch (Exception error)
            {
                logger.LogError(error, "Canvas sync scheduling failed.");
                try { await Task.Delay(TimeSpan.FromMinutes(1), stopping); }
                catch (OperationCanceledException) { break; }
            }
        }
    }

    /// <summary>A list's Canvas settings and last result, or null when it does not sync with Canvas. Never the URL.</summary>
    public CanvasListInfo? Describe(SqliteConnection connection, long listId)
    {
        string feedKey;
        CanvasListInfo info;
        using (var command = Sql(connection, """
            SELECT feed_key, sync_hours, term_start, last_attempt_at, last_success_at, last_error
            FROM canvas_lists WHERE list_id = $id;
            """, ("$id", listId)))
        using (var reader = command.ExecuteReader())
        {
            if (!reader.Read()) return null;
            feedKey = reader.GetString(0);
            info = new CanvasListInfo(reader.GetInt32(1), NullableString(reader, 2), [], false, NullableString(reader, 3), NullableString(reader, 4), NullableString(reader, 5));
        }
        var skipped = new List<string>();
        using (var command = Sql(connection, "SELECT course FROM canvas_skipped_courses WHERE list_id = $id ORDER BY course;", ("$id", listId)))
        using (var reader = command.ExecuteReader())
            while (reader.Read()) skipped.Add(reader.GetString(0));
        return info with { SkippedCourses = skipped, HasFeedUrl = LoadFeeds().ContainsKey(feedKey) };
    }

    private void SaveSettings(long listId, int syncHours, string? termStart, List<string> skipped, string? newUrl)
    {
        using var connection = OpenConnection(connectionString);
        using var transaction = connection.BeginTransaction();
        var feedKey = ScalarTx(connection, transaction, "SELECT feed_key FROM canvas_lists WHERE list_id = $id;", ("$id", listId)) as string
            ?? Guid.NewGuid().ToString("N");
        ExecuteTx(connection, transaction, """
            INSERT INTO canvas_lists (list_id, feed_key, sync_hours, term_start) VALUES ($id, $feedKey, $syncHours, $termStart)
            ON CONFLICT(list_id) DO UPDATE SET sync_hours = excluded.sync_hours, term_start = excluded.term_start;
            DELETE FROM canvas_skipped_courses WHERE list_id = $id;
            """, ("$id", listId), ("$feedKey", feedKey), ("$syncHours", syncHours), ("$termStart", termStart));
        foreach (var course in skipped)
            ExecuteTx(connection, transaction, "INSERT INTO canvas_skipped_courses (list_id, course) VALUES ($id, $course);", ("$id", listId), ("$course", course));
        transaction.Commit();
        if (newUrl is not null) UpdateFeeds(feeds => feeds[feedKey] = newUrl);
        logger.LogInformation("Canvas settings saved for list {ListId}: every {Hours} hour(s), {Skipped} course(s) left out.", listId, syncHours, skipped.Count);
    }

    /// <summary>
    /// Downloads the feed (unless feedText is given) and brings the list's tasks up to date in one transaction. A failed
    /// download is recorded as the list's last error and thrown as a <see cref="CanvasFeedException"/>.
    /// </summary>
    private async Task<CanvasSyncResult> Sync(long listId, string? feedText, CancellationToken cancellationToken)
    {
        await syncing.WaitAsync(cancellationToken);
        try
        {
            string feedKey;
            DateOnly? termStart;
            using (var connection = OpenConnection(connectionString))
            using (var command = Sql(connection, "SELECT feed_key, term_start FROM canvas_lists WHERE list_id = $id;", ("$id", listId)))
            using (var reader = command.ExecuteReader())
            {
                if (!reader.Read()) throw new CanvasFeedException("This list does not sync with Canvas.");
                feedKey = reader.GetString(0);
                termStart = reader.IsDBNull(1) ? null : DateOnly.ParseExact(reader.GetString(1), "yyyy-MM-dd", CultureInfo.InvariantCulture);
            }
            var attemptedAt = DateTimeOffset.UtcNow.ToString("O");
            List<CanvasEvent> events;
            try
            {
                var url = LoadFeeds().GetValueOrDefault(feedKey)
                    ?? throw new CanvasFeedException("The calendar feed URL is missing on this computer. Enter it again in Edit List.");
                events = Parse(feedText ?? await Fetch(url, cancellationToken));
            }
            catch (CanvasFeedException error)
            {
                using var connection = OpenConnection(connectionString);
                Execute(connection, "UPDATE canvas_lists SET last_attempt_at = $at, last_error = $error WHERE list_id = $id;",
                    ("$at", attemptedAt), ("$error", error.Message), ("$id", listId));
                logger.LogWarning("Canvas sync for list {ListId} failed: {Error}", listId, error.Message);
                throw;
            }

            var result = Apply(listId, events, termStart, attemptedAt);
            logger.LogInformation("Canvas sync for list {ListId}: {Assignments} assignments, {Added} added, {Updated} updated.",
                listId, result.Assignments, result.Added, result.Updated);
            return result;
        }
        finally { syncing.Release(); }
    }

    private CanvasSyncResult Apply(long listId, List<CanvasEvent> events, DateOnly? termStart, string attemptedAt)
    {
        var estimated = EstimateDueDates(events, termStart);
        using var connection = OpenConnection(connectionString);
        using var transaction = connection.BeginTransaction();
        var skipped = new HashSet<string>(StringComparer.Ordinal);
        using (var command = SqlTx(connection, transaction, "SELECT course FROM canvas_skipped_courses WHERE list_id = $id;", ("$id", listId)))
        using (var reader = command.ExecuteReader())
            while (reader.Read()) skipped.Add(reader.GetString(0));

        int added = 0, updated = 0, synced = 0;
        var now = DateTimeOffset.UtcNow.ToString("O");
        foreach (var assignment in events.Where(assignment => !skipped.Contains(assignment.Course)))
        {
            synced++;
            var canvasDueAt = Timestamp(assignment.DueAt);
            var syncedDueAt = Timestamp(estimated[assignment.Uid]);
            CanvasLink? link = null;
            using (var command = SqlTx(connection, transaction, """
                SELECT a.universal_id, a.title, a.description, a.synced_due_at, i.title, i.description, i.due_at
                FROM canvas_assignments a LEFT JOIN items i ON i.universal_id = a.universal_id
                WHERE a.list_id = $id AND a.canvas_uid = $canvasUid;
                """, ("$id", listId), ("$canvasUid", assignment.Uid)))
            using (var reader = command.ExecuteReader())
                if (reader.Read())
                    link = new CanvasLink(reader.IsDBNull(0) ? null : reader.GetInt64(0), reader.GetString(1), reader.GetString(2), reader.GetString(3),
                        NullableString(reader, 4), NullableString(reader, 5), NullableString(reader, 6));

            if (link is null)
            {
                var taskNumber = Convert.ToInt64(ScalarTx(connection, transaction, "SELECT next_task_number FROM lists WHERE id = $id;", ("$id", listId)));
                var universalId = AllocateUniversalId(connection, transaction);
                ExecuteTx(connection, transaction, """
                    INSERT INTO items
                        (universal_id, list_id, display_id, parent_display_id, title, description, status,
                         created_at, updated_at, completed_at, cancelled_at, reopened_at, next_child_number, due_at, priority)
                    VALUES
                        ($uid, $id, $displayId, NULL, $title, $description, 'Open',
                         $createdAt, NULL, NULL, NULL, NULL, 1, $dueAt, 0);
                    UPDATE lists SET next_task_number = $nextNumber WHERE id = $id;
                    INSERT INTO canvas_assignments
                        (list_id, canvas_uid, universal_id, course, title, description, canvas_due_at, synced_due_at, url)
                    VALUES ($id, $canvasUid, $uid, $course, $title, $description, $canvasDueAt, $dueAt, $url);
                    """,
                    ("$uid", universalId), ("$id", listId), ("$displayId", taskNumber.ToString(CultureInfo.InvariantCulture)), ("$title", assignment.Title),
                    ("$description", assignment.Description), ("$createdAt", now), ("$dueAt", syncedDueAt), ("$nextNumber", taskNumber + 1),
                    ("$canvasUid", assignment.Uid), ("$course", assignment.Course), ("$canvasDueAt", canvasDueAt), ("$url", assignment.Url));
                added++;
                continue;
            }

            // Only what still matches the last sync follows Canvas; what the user changed stays. A deleted or moved task
            // (no universal_id) is never added back.
            if (link.UniversalId is { } taskUid && link.TaskTitle is not null)
            {
                var title = link.TaskTitle == link.Title ? assignment.Title : link.TaskTitle;
                var description = link.TaskDescription == link.Description ? assignment.Description : link.TaskDescription!;
                var dueAt = link.TaskDueAt == link.SyncedDueAt ? syncedDueAt : link.TaskDueAt;
                if (title != link.TaskTitle || description != link.TaskDescription || dueAt != link.TaskDueAt)
                {
                    ExecuteTx(connection, transaction, """
                        UPDATE items SET title = $title, description = $description, due_at = $dueAt, updated_at = $updatedAt
                        WHERE universal_id = $uid;
                        """, ("$title", title), ("$description", description), ("$dueAt", dueAt), ("$updatedAt", now), ("$uid", taskUid));
                    updated++;
                }
            }
            ExecuteTx(connection, transaction, """
                UPDATE canvas_assignments SET course = $course, title = $title, description = $description,
                    canvas_due_at = $canvasDueAt, synced_due_at = $syncedDueAt, url = $url
                WHERE list_id = $id AND canvas_uid = $canvasUid;
                """, ("$course", assignment.Course), ("$title", assignment.Title), ("$description", assignment.Description), ("$canvasDueAt", canvasDueAt),
                ("$syncedDueAt", syncedDueAt), ("$url", assignment.Url), ("$id", listId), ("$canvasUid", assignment.Uid));
        }
        ExecuteTx(connection, transaction, """
            UPDATE canvas_lists SET last_attempt_at = $at, last_success_at = $at, last_error = NULL WHERE list_id = $id;
            """, ("$at", attemptedAt), ("$id", listId));
        transaction.Commit();
        return new CanvasSyncResult(synced, added, updated);
    }

    private List<long> DueLists()
    {
        var due = new List<long>();
        using var connection = OpenConnection(connectionString);
        using var command = Sql(connection, """
            SELECT c.list_id, c.sync_hours, c.last_attempt_at FROM canvas_lists c JOIN lists l ON l.id = c.list_id
            WHERE l.archived = 0 ORDER BY c.list_id;
            """);
        using var reader = command.ExecuteReader();
        while (reader.Read())
        {
            var last = reader.IsDBNull(2) ? (DateTimeOffset?)null : DateTimeOffset.Parse(reader.GetString(2), CultureInfo.InvariantCulture);
            if (last is null || DateTimeOffset.UtcNow - last >= TimeSpan.FromHours(reader.GetInt32(1))) due.Add(reader.GetInt64(0));
        }
        return due;
    }

    /// <summary>
    /// Each assignment's due date, moved forward 364 days at a time (keeping its weekday) while it falls before the term
    /// start, or with no term start, more than <see cref="StaleBeforeMedian"/> before the median date of its course.
    /// </summary>
    internal static Dictionary<string, DateTimeOffset> EstimateDueDates(List<CanvasEvent> events, DateOnly? termStart)
    {
        var medians = events.GroupBy(assignment => assignment.Course).ToDictionary(course => course.Key, course =>
        {
            var ticks = course.Select(assignment => assignment.DueAt.UtcTicks).Order().ToList();
            return new DateTimeOffset(ticks[ticks.Count / 2], TimeSpan.Zero);
        });
        var termCutoff = termStart is { } start ? LocalTime(start.ToDateTime(TimeOnly.MinValue)) : (DateTimeOffset?)null;
        var result = new Dictionary<string, DateTimeOffset>(StringComparer.Ordinal);
        foreach (var assignment in events)
        {
            var cutoff = termCutoff ?? medians[assignment.Course] - StaleBeforeMedian;
            var due = assignment.DueAt;
            for (var shifts = 0; due < cutoff && shifts < MaxYearShifts; shifts++) due = due.AddDays(364);
            result[assignment.Uid] = due;
        }
        return result;
    }

    private static List<CanvasCourse> Courses(List<CanvasEvent> events) =>
        events.GroupBy(assignment => assignment.Course)
            .Select(course => new CanvasCourse(course.Key, course.Count(), Timestamp(course.Max(assignment => assignment.DueAt))))
            .OrderByDescending(course => course.LatestDueAt, StringComparer.Ordinal)
            .ToList();

    /// <summary>
    /// The assignments in an iCalendar feed. Canvas names assignment events event-assignment-... (other calendar
    /// events, such as class meetings, are not tasks) and puts the course in brackets at the end of the summary.
    /// </summary>
    internal static List<CanvasEvent> Parse(string text)
    {
        if (!text.Contains("BEGIN:VCALENDAR", StringComparison.Ordinal))
            throw new CanvasFeedException("That address did not return a calendar feed. Copy the Calendar Feed link from Canvas's Calendar page.");
        var unfolded = Regex.Replace(text.Replace("\r\n", "\n").Replace('\r', '\n'), "\n[ \t]", "");
        var events = new Dictionary<string, CanvasEvent>(StringComparer.Ordinal);
        Dictionary<string, (string Parameters, string Value)>? properties = null;
        foreach (var line in unfolded.Split('\n'))
        {
            if (line == "BEGIN:VEVENT") { properties = new(StringComparer.Ordinal); continue; }
            if (line == "END:VEVENT")
            {
                if (properties is not null && ReadAssignment(properties) is { } assignment) events[assignment.Uid] = assignment;
                properties = null;
                continue;
            }
            var colon = line.IndexOf(':');
            if (properties is null || colon <= 0) continue;
            var nameAndParameters = line[..colon];
            var separator = nameAndParameters.IndexOf(';');
            var name = (separator < 0 ? nameAndParameters : nameAndParameters[..separator]).ToUpperInvariant();
            properties.TryAdd(name, (separator < 0 ? "" : nameAndParameters[(separator + 1)..], line[(colon + 1)..]));
        }
        return [.. events.Values];
    }

    private static CanvasEvent? ReadAssignment(Dictionary<string, (string Parameters, string Value)> properties)
    {
        var uid = properties.GetValueOrDefault("UID").Value?.Trim();
        if (uid is null || !uid.StartsWith("event-assignment-", StringComparison.Ordinal)) return null;
        var due = properties.TryGetValue("DTSTART", out var start) ? ParseTime(start.Parameters, start.Value)
            : properties.TryGetValue("DTEND", out var end) ? ParseTime(end.Parameters, end.Value) : null;
        if (due is null) return null;
        var summary = Unescape(properties.GetValueOrDefault("SUMMARY").Value ?? "").Trim();
        var match = Regex.Match(summary, @"^(?<title>.*?)\s*\[(?<course>[^\]]+)\]\s*$", RegexOptions.CultureInvariant);
        var title = Clip(match.Success ? match.Groups["title"].Value.Trim() : summary, MaxTaskTitleLength);
        var course = Clip(match.Success ? match.Groups["course"].Value.Trim() : "Other", MaxCourseLength);
        var description = Clip(Unescape(properties.GetValueOrDefault("DESCRIPTION").Value ?? "").Trim(), MaxTaskDescriptionLength);
        var url = properties.GetValueOrDefault("URL").Value?.Trim() ?? "";
        if (!Uri.TryCreate(url, UriKind.Absolute, out var parsedUrl) || parsedUrl.Scheme != Uri.UriSchemeHttps) url = "";
        return new CanvasEvent(Clip(uid, 500), title.Length > 0 ? title : "Untitled assignment", course.Length > 0 ? course : "Other", description, url, due.Value);
    }

    /// <summary>
    /// An iCalendar DATE-TIME (UTC with Z, in a TZID zone, or floating), or a DATE, which Canvas uses for an assignment
    /// due on a day with no time: that one is due at 23:59 on the server's clock.
    /// </summary>
    private static DateTimeOffset? ParseTime(string parameters, string value)
    {
        value = value.Trim();
        if (DateTime.TryParseExact(value, "yyyyMMdd", CultureInfo.InvariantCulture, DateTimeStyles.None, out var date))
            return LocalTime(date.AddHours(23).AddMinutes(59));
        var utc = value.EndsWith('Z');
        if (!DateTime.TryParseExact(utc ? value[..^1] : value, "yyyyMMdd'T'HHmmss", CultureInfo.InvariantCulture, DateTimeStyles.None, out var time))
            return null;
        if (utc) return new DateTimeOffset(time, TimeSpan.Zero);
        var zoneId = Regex.Match(parameters, @"(?:^|;)TZID=""?(?<zone>[^;""]+)""?", RegexOptions.CultureInvariant).Groups["zone"].Value;
        if (zoneId.Length > 0 && TimeZoneInfo.TryFindSystemTimeZoneById(zoneId, out var zone))
            return new DateTimeOffset(time, zone.GetUtcOffset(time));
        return LocalTime(time);
    }

    private static DateTimeOffset LocalTime(DateTime time) => new(time, TimeZoneInfo.Local.GetUtcOffset(time));
    private static string Timestamp(DateTimeOffset value) => value.ToUniversalTime().ToString("O", CultureInfo.InvariantCulture);
    private static string Clip(string value, int maxLength) => value.Length <= maxLength ? value : value[..maxLength].TrimEnd();
    private static string Unescape(string value) =>
        Regex.Replace(value, @"\\([\\;,nN])", match => match.Groups[1].Value is "n" or "N" ? "\n" : match.Groups[1].Value);

    /// <summary>Canvas feeds are https; plain http is accepted only from this computer, such as a local proxy.</summary>
    private static string? ValidateFeedUrl(string url)
    {
        if (url.Length > MaxUrlLength) return "The calendar feed URL is too long.";
        if (!Uri.TryCreate(url, UriKind.Absolute, out var uri) || !(uri.Scheme == Uri.UriSchemeHttps || (uri.Scheme == Uri.UriSchemeHttp && uri.IsLoopback)))
            return "Enter the calendar feed's full https:// address, copied from Canvas > Calendar > Calendar Feed.";
        return null;
    }

    private static async Task<string> Fetch(string url, CancellationToken cancellationToken)
    {
        var host = new Uri(url).Host;
        try
        {
            using var response = await Http.GetAsync(url, HttpCompletionOption.ResponseHeadersRead, cancellationToken);
            if (!response.IsSuccessStatusCode)
                throw new CanvasFeedException($"{host} refused the calendar feed (HTTP {(int)response.StatusCode}). Copy the Calendar Feed link from Canvas again.");
            if (response.Content.Headers.ContentLength > MaxFeedBytes)
                throw new CanvasFeedException("The calendar feed is larger than 10 MiB.");
            await using var input = await response.Content.ReadAsStreamAsync(cancellationToken);
            using var buffer = new MemoryStream();
            var chunk = new byte[81920];
            int read;
            while ((read = await input.ReadAsync(chunk, cancellationToken)) > 0)
            {
                if (buffer.Length + read > MaxFeedBytes) throw new CanvasFeedException("The calendar feed is larger than 10 MiB.");
                buffer.Write(chunk, 0, read);
            }
            return Encoding.UTF8.GetString(buffer.GetBuffer(), 0, (int)buffer.Length);
        }
        catch (HttpRequestException error) { throw new CanvasFeedException($"Could not reach {host}: {error.Message}"); }
        catch (TaskCanceledException) when (!cancellationToken.IsCancellationRequested)
        {
            throw new CanvasFeedException($"{host} did not send the calendar feed within 30 seconds.");
        }
    }

    private static HttpClient CreateHttpClient()
    {
        var client = new HttpClient { Timeout = TimeSpan.FromSeconds(30) };
        client.DefaultRequestHeaders.UserAgent.ParseAdd($"TaskList/{typeof(CanvasSync).Assembly.GetName().Version!.ToString(3)}");
        return client;
    }

    private string? SavedFeedUrl(long listId)
    {
        using var connection = OpenConnection(connectionString);
        return Scalar(connection, "SELECT feed_key FROM canvas_lists WHERE list_id = $id;", ("$id", listId)) is string feedKey
            ? LoadFeeds().GetValueOrDefault(feedKey) : null;
    }

    /// <summary>Forgets URLs whose list no longer syncs: deleted, cleared by Fresh Start, or replaced by a restore.</summary>
    private void PruneFeeds()
    {
        var keys = new HashSet<string>(StringComparer.Ordinal);
        using (var connection = OpenConnection(connectionString))
        using (var command = Sql(connection, "SELECT feed_key FROM canvas_lists;"))
        using (var reader = command.ExecuteReader())
            while (reader.Read()) keys.Add(reader.GetString(0));
        if (LoadFeeds().Keys.Any(key => !keys.Contains(key)))
            UpdateFeeds(feeds => { foreach (var key in feeds.Keys.Where(key => !keys.Contains(key)).ToList()) feeds.Remove(key); });
    }

    private Dictionary<string, string> LoadFeeds()
    {
        lock (feedsLock)
        {
            if (!File.Exists(feedsPath)) return new(StringComparer.Ordinal);
            try { return JsonSerializer.Deserialize<Dictionary<string, string>>(File.ReadAllText(feedsPath), JsonOptions) ?? new(StringComparer.Ordinal); }
            catch (JsonException error)
            {
                logger.LogError(error, "{File} is damaged, so Canvas lists need their feed URLs entered again.", Path.GetFileName(feedsPath));
                return new(StringComparer.Ordinal);
            }
        }
    }

    /// <summary>Changes data/canvas-feeds.json, written to a temporary file first and readable only by TaskList's account.</summary>
    private void UpdateFeeds(Action<Dictionary<string, string>> change)
    {
        lock (feedsLock)
        {
            var feeds = LoadFeeds();
            change(feeds);
            var temporaryPath = feedsPath + ".tmp";
            var options = new FileStreamOptions { Mode = FileMode.Create, Access = FileAccess.Write };
            if (!OperatingSystem.IsWindows()) options.UnixCreateMode = UnixFileMode.UserRead | UnixFileMode.UserWrite;
            using (var stream = new FileStream(temporaryPath, options))
            {
                JsonSerializer.Serialize(stream, feeds, JsonOptions);
                stream.Flush(flushToDisk: true);
            }
            File.Move(temporaryPath, feedsPath, overwrite: true);
        }
    }

    private sealed record CanvasLink(long? UniversalId, string Title, string Description, string SyncedDueAt, string? TaskTitle, string? TaskDescription, string? TaskDueAt);
}

/// <summary>A problem with the feed, worded for the person: shown in Edit List and recorded as the list's last error.</summary>
sealed class CanvasFeedException(string message) : Exception(message);

record CanvasEvent(string Uid, string Title, string Course, string Description, string Url, DateTimeOffset DueAt);
record CanvasCourse(string Name, int Assignments, string LatestDueAt);
record CanvasSyncResult(int Assignments, int Added, int Updated);
/// <summary>A Canvas list's settings and last sync. HasFeedUrl says whether this computer has its URL; the URL itself is never sent.</summary>
record CanvasListInfo(int SyncHours, string? TermStart, IReadOnlyList<string> SkippedCourses, bool HasFeedUrl, string? LastAttemptAt, string? LastSuccessAt, string? LastError);
record CanvasCoursesRequest(string? FeedUrl, long? ListId);
record CanvasSettingsRequest(string? FeedUrl, int? SyncHours, string? TermStart, List<string>? SkippedCourses);
