// Workflow management of the contract cases (Tasselli 0.40 and later): MapTasselliWorkflows behind the BFF secret, as a
// product maps it, over the workflow store of the host's SQLite database. One kind of entity with a variant; every signed-in
// person may draw in two scopes, and any other answers 404. The same routes are mapped a second time under
// /workflows-stepped with a step-up on Publish: a sign-in or a proof younger than two minutes, and
// no elevation window.
using System.Security.Claims;
using System.Text.Json;
using System.Threading.RateLimiting;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection.Extensions;
using Tasselli.Application.Security.StrongAuthentication;
using Tasselli.Authentication.AspNetCore;
using Tasselli.Tenancy;
using Tasselli.Workflows;
using Tasselli.Workflows.AspNetCore;
using Tasselli.Workflows.EntityFrameworkCore;

internal static class ContractWorkflows
{
    public const string Policy = "contract-workflows";
    public const string RateLimit = "contract-workflows-limit";
    public const string Scope = "contract:desk";
    public const string OtherScope = "contract/desk-other";

    public static void AddServices(IServiceCollection services)
    {
        services.AddAuthorizationBuilder().AddPolicy(Policy, policy => policy.RequireAuthenticatedUser());
        services.AddRateLimiter(options =>
        {
            options.RejectionStatusCode = StatusCodes.Status429TooManyRequests;
            options.AddPolicy(RateLimit, _ => RateLimitPartition.GetNoLimiter("workflows"));
        });
        services.TryAddSingleton(TimeProvider.System);
        services.AddTasselliSingleTenantDatabase<ContractContext>();
        services.AddSingleton<IWorkflowAccess, ContractWorkflowAccess>();
        services.AddSingleton<IWorkflowVariants, ContractWorkflowVariants>();
        services.AddTasselliWorkflows(workflows =>
            workflows.Kind<ContractTicket>("ticket", ticket =>
                ticket
                    .State(row => row.State)
                    .Scope(_ => Scope)
                    .Variant(row => row.Variant)
                    .Field("resolution", row => row.Resolution)
                    .Mark("won", "The deal was won")
                    .Trigger("answered", "The customer answered")
            )
        );
        services.AddTasselliWorkflowStore<ContractContext>();
    }

    public static void Map(WebApplication app)
    {
        app.MapTasselliWorkflows("/workflows", Policy, RateLimit);
        app.MapTasselliWorkflows("/workflows-stepped", Policy, RateLimit)
            .Publish.RequireTasselliAssurance(AuthenticationAssurance.Primary, TimeSpan.FromMinutes(2), allowElevation: false);
        // Test control: the first workflow of a scope, as the product publishes it when it creates a tenant.
        app.MapPost(
            "/contract/test/workflows/seed",
            async (string scope, JsonElement definition, IWorkflowManagement management, CancellationToken cancellationToken) =>
                Results.Ok(new { published = await management.SeedAsync(scope, "ticket", null, definition, cancellationToken) })
        );
    }

    public static void Model(ModelBuilder modelBuilder)
    {
        modelBuilder.ApplyTasselliWorkflows();
        modelBuilder.Entity<ContractTicket>().HasWorkflowState(row => row.State);
    }
}

internal sealed class ContractTicket
{
    public Guid Id { get; set; } = Guid.CreateVersion7();
    public string State { get; set; } = "";
    public string? Variant { get; set; }
    public string? Resolution { get; set; }
}

internal sealed class ContractWorkflowVariants : IWorkflowVariants
{
    public Task<IReadOnlyList<WorkflowOption>> ListAsync(string kind, string scope, CancellationToken cancellationToken) =>
        Task.FromResult<IReadOnlyList<WorkflowOption>>([new("bug", "Bug")]);
}

internal sealed class ContractWorkflowAccess : IWorkflowAccess
{
    public ValueTask<bool> CanManageAsync(ClaimsPrincipal caller, string scope, string kind, CancellationToken cancellationToken) =>
        ValueTask.FromResult(
            caller.Identity?.IsAuthenticated == true && (scope == ContractWorkflows.Scope || scope == ContractWorkflows.OtherScope)
        );
}
