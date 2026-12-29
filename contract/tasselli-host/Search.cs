// Search and usage memory of the contract cases (Tasselli 0.37 and later): MapTasselliSearch and MapTasselliUsage behind
// the BFF secret, as a product maps them, over the memory store. Every signed-in person shares one scope. Four providers
// stand in for a product's modules: "orders" answers every query that names an order, "slow" outlasts its own timeout
// (the answer says incomplete), "waiter" holds the query until Tasselli cancels it and counts the queries it held and the
// cancellations (a test control reads both, which is how the case sees the browser's abort reach the host), and "invoices" needs a
// permission the authorizer refuses. The usage resolver allows every key but the ones that name "hidden-" (left out, kept) and
// "gone-" (forgotten).
using System.Collections.Immutable;
using System.Security.Claims;
using System.Threading.RateLimiting;
using Tasselli.Application.Scoping;
using Tasselli.Application.Search;
using Tasselli.Application.Usage;
using Tasselli.Infrastructure.Search;
using Tasselli.Infrastructure.Usage;
using Tasselli.Kernel.AspNetCore;
using Tasselli.Kernel.Security;
using Tasselli.Kernel.Security.Authorization;
using Tasselli.Search.AspNetCore;

internal static class ContractSearch
{
    public const string Policy = "contract-search";
    public const string RateLimit = "contract-search-limit";

    private static int held;
    private static int cancelled;

    public static int Held => Volatile.Read(ref held);

    public static int Cancelled => Volatile.Read(ref cancelled);

    public static void Holding() => Interlocked.Increment(ref held);

    public static void Counted() => Interlocked.Increment(ref cancelled);

    public static void AddServices(IServiceCollection services)
    {
        services.AddAuthorizationBuilder().AddPolicy(Policy, policy => policy.RequireAuthenticatedUser());
        services.AddRateLimiter(options =>
        {
            options.RejectionStatusCode = StatusCodes.Status429TooManyRequests;
            // One bucket per session, as the guide demands.
            options.AddPolicy(
                RateLimit,
                http =>
                    RateLimitPartition.GetTokenBucketLimiter(
                        http.User.FindFirst("tasselli:session_id")?.Value ?? "none",
                        _ => new TokenBucketRateLimiterOptions
                        {
                            TokenLimit = 100,
                            TokensPerPeriod = 100,
                            ReplenishmentPeriod = TimeSpan.FromSeconds(10),
                            QueueLimit = 0,
                        }
                    )
            );
        });
        services.AddTasselliAuthorization(
            new PermissionDefinition("orders.read", "contract", "Orders."),
            new PermissionDefinition("invoices.read", "contract", "Invoices."),
            new PermissionDefinition("everyone.search", "contract", "Everyone.")
        );
        services.AddScoped<IPermissionRequestBinder, ContractSearchBinder>();
        services.AddSingleton<IPermissionAuthorizer, ContractSearchPermissions>();
        services.AddSingleton<IWorkScopeSource, ContractWorkScope>();
        services.AddTasselliSearch(options =>
        {
            // Long enough that only a cancellation, or a provider's own timeout, ends a call during a case.
            options.Deadline = TimeSpan.FromSeconds(5);
            options.ProviderTimeout = TimeSpan.FromSeconds(4);
            options.MaximumResults = 20;
        });
        services.AddTasselliSearchProvider<OrdersProvider>(new("orders", ["orders.read"], ["order"]));
        services.AddTasselliSearchProvider<SlowProvider>(new("slow", ["everyone.search"], ["slow"]) { Timeout = TimeSpan.FromMilliseconds(300) });
        services.AddTasselliSearchProvider<WaiterProvider>(new("waiter", ["everyone.search"], ["waiter"]));
        services.AddTasselliSearchProvider<InvoicesProvider>(new("invoices", ["invoices.read"], ["invoice"]));
        services.AddSingleton<IUsageItemResolver, ContractUsageResolver>();
        services.AddTasselliUsage();
        services.AddTasselliUsageMemoryStore();
    }

    public static void Map(WebApplication app)
    {
        app.MapTasselliSearch("/search", Policy, RateLimit);
        app.MapTasselliUsage("/usage", Policy, RateLimit);
        // Test control: how many queries the waiter held, and how many saw their cancellation token fire.
        app.MapGet("/contract/test/search/waiter", () => Results.Json(new { held = Held, cancelled = Cancelled }));
    }
}

internal sealed class ContractSearchBinder : IPermissionRequestBinder
{
    public Task<PermissionBinding?> BindAsync(ClaimsPrincipal principal, object? resource, CancellationToken cancellationToken = default)
    {
        string? authority = principal.FindFirst("tasselli:authority")?.Value;
        string? user = principal.FindFirst(TasselliClaimTypes.UserId)?.Value;
        return Task.FromResult(
            authority is null || user is null
                ? null
                : new PermissionBinding(new PermissionActor(authority, user, PermissionActorKind.Human))
        );
    }
}

internal sealed class ContractSearchPermissions : IPermissionAuthorizer
{
    public Task<bool> IsGrantedAsync(PermissionRequest request, CancellationToken cancellationToken = default) =>
        Task.FromResult(request.Permission.Id != "invoices.read");
}

internal sealed class ContractWorkScope : IWorkScopeSource
{
    public ValueTask<WorkScope?> ResolveAsync(ClaimsPrincipal user, CancellationToken cancellationToken) =>
        ValueTask.FromResult<WorkScope?>(new("contract-tenant", "contract-company", "contract-app"));
}

internal sealed class OrdersProvider : ISearchProvider
{
    public Task<IReadOnlyList<SearchHit>> SearchAsync(SearchQuery query, CancellationToken cancellationToken) =>
        Task.FromResult<IReadOnlyList<SearchHit>>(
            query.Text.Contains("order", StringComparison.OrdinalIgnoreCase)
                ?
                [
                    new SearchHit("order", "8812", "Order 8812", 0.9) { Subtitle = "Example Ltd", Link = "/orders/8812", Group = "orders" },
                    new SearchHit("order", "8813", "Order 8813", 0.5) { Link = "/orders/8813", Group = "orders" },
                ]
                : []
        );
}

internal sealed class SlowProvider : ISearchProvider
{
    public async Task<IReadOnlyList<SearchHit>> SearchAsync(SearchQuery query, CancellationToken cancellationToken)
    {
        if (query.Text.Contains("slow", StringComparison.OrdinalIgnoreCase))
        {
            await Task.Delay(TimeSpan.FromSeconds(30), cancellationToken);
        }
        return [];
    }
}

internal sealed class WaiterProvider : ISearchProvider
{
    public async Task<IReadOnlyList<SearchHit>> SearchAsync(SearchQuery query, CancellationToken cancellationToken)
    {
        if (query.Text.Contains("wait", StringComparison.OrdinalIgnoreCase))
        {
            ContractSearch.Holding();
            try
            {
                await Task.Delay(Timeout.Infinite, cancellationToken);
            }
            catch (OperationCanceledException)
            {
                ContractSearch.Counted();
                throw;
            }
        }
        return [];
    }
}

internal sealed class InvoicesProvider : ISearchProvider
{
    public Task<IReadOnlyList<SearchHit>> SearchAsync(SearchQuery query, CancellationToken cancellationToken) =>
        Task.FromResult<IReadOnlyList<SearchHit>>([new SearchHit("invoice", "142", "INV-142", 1) { Link = "/invoices/142", Group = "invoices" }]);
}

internal sealed class ContractUsageResolver : IUsageItemResolver
{
    public ValueTask<UsageResolution> ResolveAsync(UsageCaller caller, WorkScope scope, IReadOnlyList<UsageKey> keys, CancellationToken cancellationToken)
    {
        List<UsageItem> allowed = [];
        List<UsageKey> forget = [];
        foreach (UsageKey key in keys)
        {
            if (key.Id.Contains("hidden-", StringComparison.Ordinal))
            {
                continue;
            }
            if (key.Id.Contains("gone-", StringComparison.Ordinal))
            {
                forget.Add(key);
                continue;
            }
            allowed.Add(
                key.Kind switch
                {
                    UsageKind.Page => new UsageItem(key, "Page " + key.Id, "/pages/" + key.Id),
                    UsageKind.Action => new UsageItem(key, "Action " + key.Id, "/actions/" + key.Id),
                    _ => new UsageItem(key, "Record " + key.Id, "/records/" + key.Id.Replace(':', '/')) { Subtitle = "Remembered" },
                }
            );
        }
        return ValueTask.FromResult(new UsageResolution(allowed) { Forget = forget });
    }
}
