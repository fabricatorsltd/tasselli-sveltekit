// A minimal Foundation 0.28.0 host for the Kit's contract test: the browser session routes, the identity, login and
// password routes, one seeded person, and two product writes that need a step-up. It listens on plain HTTP on the
// loopback address and stands in for a TLS-terminating proxy itself, because Foundation's browser routes require
// HTTPS. Never deploy it: the clock route moves its time for everyone.
using System.Collections.Immutable;
using System.Security.Cryptography;
using Fabricators.Application.Security;
using Fabricators.Application.Security.Passwords;
using Fabricators.Application.Security.StrongAuthentication;
using Fabricators.Authentication;
using Fabricators.Authentication.AspNetCore;
using Fabricators.Authentication.EntityFrameworkCore;
using Fabricators.Authentication.OpenIdConnect;
using Fabricators.Application.Security.OpenIdConnect;
using Fabricators.Infrastructure.Security;
using Fabricators.Kernel.AspNetCore;
using Microsoft.EntityFrameworkCore;

string Setting(string name) =>
    Environment.GetEnvironmentVariable(name) is { Length: > 0 } value
        ? value
        : throw new InvalidOperationException($"{name} is not set.");

string publicOrigin = Setting("CONTRACT_PUBLIC_ORIGIN");
string bffSecret = Setting("CONTRACT_BFF_SECRET");
string database = Setting("CONTRACT_DATABASE");
string login = Setting("CONTRACT_LOGIN");
string password = Setting("CONTRACT_PASSWORD");
var subject = new AuthenticationSubject(ContractDefaults.Authority, "user-1");

WebApplicationBuilder builder = WebApplication.CreateBuilder(args);
builder.Logging.SetMinimumLevel(LogLevel.Warning);
builder.Logging.AddFilter("Microsoft.Hosting.Lifetime", LogLevel.Information);

IServiceCollection services = builder.Services;
var clock = new ShiftedClock();
services.AddSingleton(clock);
services.AddSingleton<TimeProvider>(clock);
services.AddDbContextFactory<ContractContext>(options =>
    options.UseSqlite($"Data Source={database};Pooling=False")
);
services.AddSingleton<IPasswordHasher, Argon2idPasswordHasher>();
services.AddSingleton<IAuthenticationAccountResolver>(new ContractAccounts(login, subject));
services.AddSingleton<IAuthenticationFactsSource, ContractFacts>();
services.AddStrongAuthentication(options =>
{
    options.Authority = ContractDefaults.Authority;
    options.Issuer = "Contract";
    options.Methods =
        StrongAuthenticationMethods.Primary
        | StrongAuthenticationMethods.Totp
        | StrongAuthenticationMethods.Recovery;
    // Outlives a lapsed access token, so a held proof is still good after the refresh it causes.
    options.CompletionLifetime = TimeSpan.FromMinutes(3);
});
services.AddStrongAuthenticationStore<ContractContext>();
services.AddFoundationActionLimiter<ContractContext>(options =>
    options.PartitionKey = [.. RandomNumberGenerator.GetBytes(32)]
);
services.AddFoundationPasswordStore<ContractContext>();
services.AddInteractiveSessions(options =>
{
    options.Authority = ContractDefaults.Authority;
    options.ApplicationId = ContractDefaults.ApplicationId;
    options.AccessLifetime = TimeSpan.FromMinutes(1);
});
services.AddAuthentication(InteractiveSessionDefaults.Scheme);
services.AddAuthorization();
services.AddFoundationSessionHttp(options => options.BrowserOrigins = [publicOrigin]);
services.AddFoundationIdentity(options =>
{
    options.ElevationLifetime = TimeSpan.FromMinutes(5);
    options.LoginMethods |= LoginMethods.ExternalProvider;
});
var idp = new StubIdentityProvider();
OidcProvider provider = ContractOidc.Provider(publicOrigin);
ContractOidc.AddServices(services, provider, idp, subject);

WebApplication app = builder.Build();

await using (AsyncServiceScope scope = app.Services.CreateAsyncScope())
{
    IDbContextFactory<ContractContext> factory =
        scope.ServiceProvider.GetRequiredService<IDbContextFactory<ContractContext>>();
    await using ContractContext context = await factory.CreateDbContextAsync();
    await context.Database.EnsureDeletedAsync();
    await context.Database.EnsureCreatedAsync();
    await scope
        .ServiceProvider.GetRequiredService<PasswordCredentialService>()
        .SetPasswordAsync(subject, password, "contract:seed", FactorChangeSessionEffect.Preserve);
}

// The proxy in front of a real host terminates TLS; this host is its own proxy.
app.Use((http, next) =>
{
    http.Request.Scheme = "https";
    return next(http);
});
// Only the BFF reaches the identity routes: it proves itself with the shared secret, which UseBffClientIp then
// removes. The test control routes are called by the test directly.
app.UseWhen(
    http => !http.Request.Path.StartsWithSegments("/contract/test"),
    branch =>
        branch.UseFoundationOidcBff(
            new OidcBffOptions(new Uri(publicOrigin)),
            (http, _) =>
                ValueTask.FromResult(
                    http.Request.Headers["X-Bff-Secret"] is [{ } sent]
                        && CryptographicOperations.FixedTimeEquals(
                            System.Text.Encoding.UTF8.GetBytes(sent),
                            System.Text.Encoding.UTF8.GetBytes(bffSecret)
                        )
                )
        )
);
app.UseBffClientIp(
    new BffClientIpOptions { TrustBffClientIpHeader = true, BffClientIpSecret = bffSecret }
);
app.UseRouting();
app.UseCors();
app.UseAuthentication();
app.UseAuthorization();
app.MapFoundationSessions();
app.MapFoundationIdentity();
app.MapFoundationLogin();
app.MapFoundationPasswordRoutes();

// Test control: moves this host's clock forward, so an access token lapses or a sign-in grows old without waiting.
app.MapPost(
    "/contract/test/clock",
    (ClockShift shift, ShiftedClock shifted) =>
    {
        shifted.Advance(TimeSpan.FromSeconds(shift.AdvanceSeconds));
        return Results.Ok(new { now = shifted.GetUtcNow() });
    }
);

// Test control: the person signs in at the stub provider, which answers the code for the authorization request.
app.MapPost("/contract/test/idp/authorize", (IdpSignIn signIn) => Results.Ok(new { code = idp.Authorize(new Uri(signIn.Url)) }));

// The product's OIDC begin route, called by the BFF with the session's CSRF token.
app.MapPost(
    "/contract/oidc/begin",
    async (HttpContext http, OidcLoginBridge bridge) =>
    {
        OidcLoginContext context;
        try
        {
            context = FoundationOidcLogin.CreateContext(http, "/done");
        }
        catch (StrongAuthenticationException)
        {
            http.Response.StatusCode = StatusCodes.Status403Forbidden;
            return;
        }
        await bridge.BeginAsync(http, provider, context);
    }
);

// A product read, and product writes behind a step-up younger than two minutes: one also takes the session's
// elevation window, the other only a proof.
app.MapGet("/contract/orders", () => Results.Ok(Envelope.Of(new { orders = Array.Empty<object>() })))
    .RequireAuthorization();
app.MapPost("/contract/orders/approve", () => Results.Ok(Envelope.Of(new { approved = true })))
    .RequireAuthorization()
    .RequireFoundationAssurance(AuthenticationAssurance.Primary, TimeSpan.FromMinutes(2), allowElevation: true);
app.MapPost("/contract/orders/cancel", () => Results.Ok(Envelope.Of(new { cancelled = true })))
    .RequireAuthorization()
    .RequireFoundationAssurance(AuthenticationAssurance.Primary, TimeSpan.FromMinutes(2), allowElevation: false);

app.Run();

internal static class ContractDefaults
{
    public const string Authority = "contract";
    public const string ApplicationId = "contract";
}

internal sealed record ClockShift(int AdvanceSeconds);

internal sealed record IdpSignIn(string Url);

internal static class Envelope
{
    public static object Of(object value) => new { isSuccess = true, value, error = (object?)null };
}

internal sealed class ShiftedClock : TimeProvider
{
    private long _offsetTicks;

    public void Advance(TimeSpan by) => Interlocked.Add(ref _offsetTicks, by.Ticks);

    public override DateTimeOffset GetUtcNow() =>
        System.GetUtcNow().AddTicks(Interlocked.Read(ref _offsetTicks));
}

internal sealed class ContractAccounts(string login, AuthenticationSubject subject)
    : IAuthenticationAccountResolver
{
    public Task<AuthenticationSubject?> FindByLoginAsync(string value, CancellationToken cancellationToken) =>
        Task.FromResult(string.Equals(value, login, StringComparison.OrdinalIgnoreCase) ? subject : null);
}

internal sealed class ContractFacts : IAuthenticationFactsSource
{
    public Task<AuthenticationPrincipalFacts?> GetPrincipalAsync(
        AuthenticationSubject subject,
        string applicationId,
        CancellationToken cancellationToken
    ) => Task.FromResult<AuthenticationPrincipalFacts?>(new(subject, []));

    public Task<AuthenticationFacts?> GetAsync(
        AuthenticationSubject subject,
        string applicationId,
        CancellationToken cancellationToken
    ) => Task.FromResult<AuthenticationFacts?>(new(new AuthenticationPrincipalFacts(subject, [])));

    public Task<AuthenticationTenantFacts?> GetTenantAsync(
        AuthenticationSubject subject,
        string applicationId,
        string tenantId,
        CancellationToken cancellationToken
    ) => Task.FromResult<AuthenticationTenantFacts?>(null);
}

internal sealed class ContractContext(DbContextOptions<ContractContext> options) : DbContext(options)
{
    protected override void OnModelCreating(ModelBuilder modelBuilder)
    {
        modelBuilder.ApplyConfiguration(new AuthenticationAccountConfiguration());
        modelBuilder.ApplyConfiguration(new AuthenticationCredentialConfiguration());
        modelBuilder.ApplyConfiguration(new AuthenticationChallengeConfiguration());
        modelBuilder.ApplyConfiguration(new AuthenticationAuditConfiguration());
        modelBuilder.ApplyConfiguration(new InteractiveSessionConfiguration());
        modelBuilder.ApplyConfiguration(new InteractiveSessionTokenConfiguration());
        modelBuilder.ApplyConfiguration(new AuthenticationPasswordConfiguration());
        modelBuilder.ApplyConfiguration(new ActionLimitConfiguration());
        modelBuilder.ApplyConfiguration(new LoginContinuationConfiguration());
    }
}
