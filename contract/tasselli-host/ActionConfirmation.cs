// Tasselli 0.34's action confirmation (AddTasselliActionConfirmation and its store) for the contract host, left out
// before 0.34. MapTasselliIdentity maps POST /action-confirmations/verify with it. The host's own confirmable product
// routes are a project that is deleted (phrase and a recent authentication), renamed (an acknowledgement and a body) or
// archived without an action (the guard's refusal), over an in-memory list the tests seed and read.
using System.Collections.Concurrent;
using System.Globalization;
using Microsoft.EntityFrameworkCore;
using Tasselli.Application.Security.StrongAuthentication;
using Tasselli.Authentication.ActionConfirmation;
using Tasselli.Authentication.AspNetCore;
using Tasselli.Authentication.EntityFrameworkCore;
using Tasselli.Kernel.AspNetCore;

internal static class ContractActionConfirmation
{
    public static void AddServices(IServiceCollection services)
    {
        // The store consumes a ticket through the scoped context and issues through the factory.
        services.AddScoped(provider => provider.GetRequiredService<IDbContextFactory<ContractContext>>().CreateDbContext());
        // The ticket lives the shortest time the options allow, so a test can outwait it inside the one minute an access
        // credential lasts on this host.
        services.AddTasselliActionConfirmation(options => options.TicketLifetime = TimeSpan.FromSeconds(30));
        services.AddTasselliActionConfirmationStore<ContractContext>();
    }

    // A project the product keeps: a name, a concurrency version and how often a write took effect on it.
    private sealed class Project(string name)
    {
        public string Name { get; set; } = name;
        public long Version { get; set; } = 1;
        public int Effects { get; set; }
    }

    private sealed record Seed(string Name);

    private sealed record Rename(string Name);

    public static void Map(WebApplication app)
    {
        var projects = new ConcurrentDictionary<Guid, Project>();
        object gate = new();

        // Test control: a project the tests can name, its version moved (the state changed under a ticket) and the list.
        app.MapPost("/contract/test/projects", (Seed seed) =>
        {
            Guid id = Guid.NewGuid();
            projects[id] = new Project(seed.Name);
            return Results.Ok(new { id });
        });
        app.MapPost("/contract/test/projects/{id:guid}/touch", (Guid id) =>
        {
            if (!projects.TryGetValue(id, out Project? project))
            {
                return Results.NotFound();
            }
            lock (gate)
            {
                project.Version++;
            }
            return Results.NoContent();
        });
        app.MapGet("/contract/test/projects", () => Results.Ok(projects.Select(pair => new { id = pair.Key, name = pair.Value.Name, version = pair.Value.Version, effects = pair.Value.Effects })));

        // Deleted after the person types its name and has authenticated in the last half minute.
        app.MapDelete(
                "/contract/projects/{id:guid}",
                async (Guid id, HttpContext http, CancellationToken cancellationToken) =>
                {
                    await http.ConsumeTasselliActionTicketAsync(cancellationToken);
                    return projects.TryRemove(id, out _) ? Results.NoContent() : Results.NotFound();
                }
            )
            .RequireAuthorization()
            .RequireTasselliActionConfirmation(
                "project.delete",
                action =>
                {
                    action.Phrase = ActionPhrase.DisplayName;
                    action.Assurance = new AssuranceRequirement(AuthenticationAssurance.Primary, TimeSpan.FromSeconds(30));
                    action.Describe = context => new ActionRequest([new("project", context.Argument<Guid>(0).ToString())], ActionPayload.Create());
                    action.Resolve = (context, _, _) => ValueTask.FromResult(Resolve(projects, context.Argument<Guid>(0)));
                }
            );

        // Renamed after an acknowledgement; the new name is part of what the ticket is bound to.
        app.MapPost(
                "/contract/projects/{id:guid}/rename",
                async (Guid id, Rename rename, HttpContext http, CancellationToken cancellationToken) =>
                {
                    await http.ConsumeTasselliActionTicketAsync(cancellationToken);
                    if (!projects.TryGetValue(id, out Project? project))
                    {
                        return Results.NotFound();
                    }
                    lock (gate)
                    {
                        project.Name = rename.Name;
                        project.Version++;
                        project.Effects++;
                    }
                    return Results.Ok(Envelope.Of(new { name = project.Name }));
                }
            )
            .RequireAuthorization()
            .RequireTasselliActionConfirmation(
                "project.rename",
                action =>
                {
                    action.Phrase = ActionPhrase.None;
                    action.Describe = context => new ActionRequest(
                        [new("project", context.Argument<Guid>(0).ToString())],
                        ActionPayload.Create().Add("name", context.Argument<Rename>(1).Name)
                    );
                    action.Resolve = (context, _, _) => ValueTask.FromResult(Resolve(projects, context.Argument<Guid>(0)));
                }
            );

        // A write that declares no action: a first call that asks for the guard is refused before this runs.
        app.MapPost("/contract/projects/{id:guid}/archive", (Guid id) =>
            {
                if (!projects.TryGetValue(id, out Project? project))
                {
                    return Results.NotFound();
                }
                lock (gate)
                {
                    project.Effects++;
                }
                return Results.NoContent();
            })
            .RequireAuthorization();
    }

    private static ActionState? Resolve(ConcurrentDictionary<Guid, Project> projects, Guid id) =>
        projects.TryGetValue(id, out Project? project)
            ? new ActionState([new(project.Version.ToString(CultureInfo.InvariantCulture), project.Name)])
            : null;
}
