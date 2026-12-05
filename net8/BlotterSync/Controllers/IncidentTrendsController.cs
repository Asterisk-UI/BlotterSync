using BlotterSync.Audit;
using BlotterSync.Models;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;
using Microsoft.EntityFrameworkCore;

namespace BlotterSync.Controllers;

[ApiController]
[Authorize(Roles = "Admin")]
[Route("api/staff/incident-trends")]
public sealed class IncidentTrendsController(BlotterSyncContext db) : ControllerBase
{
    private static readonly TimeSpan PhilippineOffset = TimeSpan.FromHours(8);

    [HttpGet]
    [AuditOperation("Read", "IncidentTrends")]
    [ResponseCache(NoStore = true, Location = ResponseCacheLocation.None)]
    public async Task<IActionResult> Get(CancellationToken ct, int days = 28, int? categoryId = null)
    {
        if (days is not (7 or 28 or 84))
            return BadRequest("Choose a reporting period of 7, 28, or 84 days.");
        if (categoryId.HasValue && !await db.Categories.AnyAsync(c => c.CategoryId == categoryId, ct))
            return BadRequest("Unknown incident category.");

        // Compare completed Philippine calendar days and use exclusive upper bounds.
        var end = DateOnly.FromDateTime(DateTimeOffset.UtcNow.ToOffset(PhilippineOffset).DateTime);
        var start = end.AddDays(-days);
        var previousStart = start.AddDays(-days);
        var fromUtc = MidnightUtc(previousStart);
        var beforeUtc = MidnightUtc(end);
        var records = db.BlotterRecords.AsNoTracking().Where(record =>
            record.IncidentDate >= fromUtc && record.IncidentDate < beforeUtc &&
            record.Status != BlotterRecord.ArchivedStatus);
        if (categoryId is { } id)
            records = records.Where(record => record.CategoryId == id);

        var bucketDays = days == 7 ? 1 : 7;
        var counts = new int[days / bucketDays];
        var previousTotal = 0;
        var categories = new Dictionary<(int Id, string Name), int>();
        var statuses = new Dictionary<string, int>(StringComparer.Ordinal);

        var rows = records.Select(record => new
        {
            record.IncidentDate,
            record.CategoryId,
            CategoryName = record.Category.Name,
            record.Status
        });
        await foreach (var row in rows.AsAsyncEnumerable().WithCancellation(ct))
        {
            var date = DateOnly.FromDateTime(row.IncidentDate.Add(PhilippineOffset));
            if (date < start)
            {
                previousTotal++;
                continue;
            }

            counts[(date.DayNumber - start.DayNumber) / bucketDays]++;
            var category = (row.CategoryId, row.CategoryName);
            categories[category] = categories.GetValueOrDefault(category) + 1;
            statuses[row.Status] = statuses.GetValueOrDefault(row.Status) + 1;
        }

        var buckets = counts.Select((count, index) =>
        {
            var bucketStart = start.AddDays(index * bucketDays);
            return new { Start = bucketStart, End = bucketStart.AddDays(bucketDays - 1), Count = count };
        }).ToArray();

        return Ok(new
        {
            Current = new { Start = start, End = end.AddDays(-1), Total = counts.Sum() },
            Previous = new { Start = previousStart, End = start.AddDays(-1), Total = previousTotal },
            Buckets = buckets,
            Categories = categories.Select(entry => new { entry.Key.Id, entry.Key.Name, Count = entry.Value })
                .OrderByDescending(entry => entry.Count).ThenBy(entry => entry.Name, StringComparer.Ordinal),
            Statuses = statuses.Select(entry => new { Name = entry.Key, Count = entry.Value })
                .OrderByDescending(entry => entry.Count).ThenBy(entry => entry.Name, StringComparer.Ordinal)
        });
    }

    private static DateTime MidnightUtc(DateOnly date) =>
        new DateTimeOffset(date.ToDateTime(TimeOnly.MinValue), PhilippineOffset).UtcDateTime;
}
