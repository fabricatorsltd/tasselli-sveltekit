// Document presence of the contract cases (Tasselli 0.35 and later): MapTasselliPresence and MapTasselliPresenceHub
// behind the BFF secret, as a product maps them, over the memory store. Every signed-in person shares one scope and
// sees the others of a resource; a resource id that starts with "denied-" is refused, one that starts with "broken-"
// makes the authorizer fail (503), and a test control revokes one resource so the hub's periodic check drops its
// watches. Beats, lifetimes and the hub's check run on short intervals so the cases need no long waits, and a session
// may hold three resources at once.
using System.Collections.Concurrent;
using System.Security.Claims;
using System.Threading.RateLimiting;
using Tasselli.Application.Presence;
using Tasselli.Application.Security.StrongAuthentication;
using Tasselli.Infrastructure.Presence;
using Tasselli.Presence.AspNetCore;
using Tasselli.Realtime.SignalR;

internal static class ContractPresence
{
    public const string Policy = "contract-presence";
    public const string RateLimit = "contract-presence-limit";
    public const string Hub = "/hubs/presence";
    public const string DeniedPrefix = "denied-";
    public const string BrokenPrefix = "broken-";

    private static readonly ConcurrentDictionary<string, bool> Revoked = new(StringComparer.Ordinal);

    public static void AddServices(IServiceCollection services)
    {
        services.AddAuthorizationBuilder().AddPolicy(Policy, policy => policy.RequireAuthenticatedUser());
        services.AddRateLimiter(options =>
        {
            // The forwarders pass a 429 on and turn any other refusal into the empty 200.
            options.RejectionStatusCode = StatusCodes.Status429TooManyRequests;
            // One bucket per session, as the guide demands: a flood of one session never reaches another.
            options.AddPolicy(
                RateLimit,
                http =>
                    RateLimitPartition.GetTokenBucketLimiter(
                        http.User.FindFirst("tasselli:session_id")?.Value ?? "none",
                        _ => new TokenBucketRateLimiterOptions
                        {
                            TokenLimit = 30,
                            TokensPerPeriod = 30,
                            ReplenishmentPeriod = TimeSpan.FromSeconds(10),
                            QueueLimit = 0,
                        }
                    )
            );
        });
        services.AddTasselliPresence(options =>
        {
            options.EntryLifetime = TimeSpan.FromSeconds(15);
            options.EditingEntryLifetime = TimeSpan.FromSeconds(30);
            options.BeatInterval = TimeSpan.FromSeconds(5);
            options.MinimumWriteInterval = TimeSpan.FromSeconds(5);
            options.MaximumResourcesPerSession = 3;
            options.SweepInterval = TimeSpan.FromSeconds(1);
        });
        services.AddTasselliPresenceMemoryStore();
        services.AddSingleton<IPresenceAuthorizer, ContractPresenceAuthorizer>();
        services.AddSingleton<IPresenceScopeSource, ContractPresenceScope>();
        services.AddTasselliPresenceHub();
        // The hub's check of its watches runs on the realtime interval: 10 seconds instead of 60, so a revoked
        // resource ends its watchers within a case's time.
        services.Configure<TasselliRealtimeOptions>(options => options.ReauthenticationInterval = TimeSpan.FromSeconds(10));
    }

    public static void Map(WebApplication app)
    {
        app.MapTasselliPresence("/presence", Policy, RateLimit);
        app.MapTasselliPresenceHub(Hub, Policy);
        // Test control: the authorizer refuses this resource id from now on.
        app.MapPost(
            "/contract/test/presence/revoke/{id}",
            (string id) =>
            {
                Revoked[id] = true;
                return Results.NoContent();
            }
        );
    }

    internal static bool IsRevoked(string id) => Revoked.ContainsKey(id);
}

internal sealed class ContractPresenceAuthorizer : IPresenceAuthorizer
{
    public async ValueTask<PresenceAccess> AuthorizeAsync(
        AuthenticationSubject subject,
        PresenceResource resource,
        CancellationToken cancellationToken
    )
    {
        await Task.Yield();
        if (resource.ResourceId.StartsWith(ContractPresence.BrokenPrefix, StringComparison.Ordinal))
        {
            throw new InvalidOperationException("The contract authorizer failed on purpose.");
        }
        return resource.ResourceId.StartsWith(ContractPresence.DeniedPrefix, StringComparison.Ordinal)
            || ContractPresence.IsRevoked(resource.ResourceId)
            ? PresenceAccess.Denied
            : PresenceAccess.Shared;
    }
}

internal sealed class ContractPresenceScope : IPresenceScopeSource
{
    public ValueTask<PresenceScope?> ResolveAsync(ClaimsPrincipal user, CancellationToken cancellationToken) =>
        ValueTask.FromResult<PresenceScope?>(new("contract-tenant", "contract-company", "contract-app"));
}
