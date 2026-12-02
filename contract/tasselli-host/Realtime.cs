// The test hub of the realtime contract cases (Tasselli 0.32 and later): mapped as a product maps its hub, with
// MapTasselliRealtime and a policy, behind the BFF secret like every other backend route. `Echo` answers, `Fail`
// throws a HubException (its message reaches the client) and `Crash` an internal error (its detail does not).
using Microsoft.AspNetCore.SignalR;
using Tasselli.Realtime.SignalR;

internal sealed class ContractTestHub : Hub
{
    public string Echo(string text) => $"echo:{text}";

    public void Fail() => throw new HubException("Contract.HubFailed");

    public void Crash() => throw new InvalidOperationException("internal detail: Server=db.internal");
}

internal static class ContractRealtime
{
    public const string Policy = "contract-realtime";

    public static void AddServices(IServiceCollection services)
    {
        services.AddAuthorizationBuilder().AddPolicy(Policy, policy => policy.RequireAuthenticatedUser());
        services.AddTasselliRealtime<ContractTestHub>();
    }

    public static void Map(WebApplication app)
    {
        app.MapTasselliRealtime<ContractTestHub>("/hubs/notices", Policy);
        // Test control: a notice to every connection, as a product's outbox would publish one after a commit.
        app.MapPost(
            "/contract/test/realtime/publish",
            async (IHubContext<ContractTestHub> hub) =>
            {
                await hub.Clients.All.SendAsync("changed", new { eventId = "contract-1", type = "contract.changed", revision = 1 });
                return Results.NoContent();
            }
        );
    }
}
