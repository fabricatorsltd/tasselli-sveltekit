// Tasselli 0.30's runtime external login for the contract host, compiled only for a 0.30 run (TasselliRuntimeLogin=true):
// one OIDC driver and two runtime providers answered by the synthetic identity provider, one by query and one by
// form_post, both on Tasselli's fixed callback /auth/external/callback. The begin routes, the intent store, the secret
// source and the completion are stand-ins for product code, not Tasselli behaviour.
//
// Only the provider's network leg is stubbed: Tasselli's runtime transport resolves DNS, refuses private addresses and
// validates TLS, which a loopback stub cannot pass, and its handler factory has no public seam. The host builds the
// transport through its internal constructor with the stub's handler, as Tasselli's own runtime fixture does, and stops
// at startup if that constructor is missing. Begin, callback, intent, cookies, origin checks and completion are Tasselli's.
using System.Collections.Concurrent;
using System.Reflection;
using System.Security.Cryptography;
using Tasselli.Application.Security;
using Tasselli.Application.Security.OpenIdConnect;
using Tasselli.Application.Security.StrongAuthentication;
using Tasselli.Authentication.AspNetCore;
using Tasselli.Authentication.OpenIdConnect;

internal static class ContractRuntimeLogin
{
    public const string Tenant = "";
    public const string QueryProvider = "runtime-query";
    public const string FormPostProvider = "runtime-post";
#if TASSELLI_PROVIDER_TEST
    // For the test of a provider: a definition nobody enabled yet, and one whose discovery document is not there.
    public const string DisabledProvider = "runtime-disabled";
    public const string BrokenProvider = "runtime-broken";
#endif
#if TASSELLI_OWN_CALLBACK
    // Each returns on an address of its own, one by query and one by form_post.
    public const string OwnQueryProvider = "runtime-own";
    public const string OwnFormPostProvider = "runtime-ownpost";
#endif
    private const string Namespace = "contract-runtime";
    private const string Revision = "1";

    private static readonly ExternalProviderDriver Driver = new("contract-oidc", ExternalLoginProtocol.OpenIdConnect)
    {
        ClientAuthentication = ExternalClientAuthentication.ClientSecretPost,
        SupportsReauthentication = true,
        AuthorizationOrigins = [new Uri(StubIdentityProvider.Issuer + "/")],
        MetadataOrigins = [new Uri(StubIdentityProvider.Issuer + "/")],
        KeyOrigins = [new Uri(StubIdentityProvider.Issuer + "/")],
        TokenOrigins = [new Uri(StubIdentityProvider.Issuer + "/")],
    };

    private static ExternalProviderDefinition Definition(string provider, bool formPost) =>
        new(new(Tenant, provider), Driver.Id, Namespace, Revision, StubIdentityProvider.RuntimeClientId, new Uri(StubIdentityProvider.Issuer))
        {
            MetadataAddress = new Uri(StubIdentityProvider.Issuer + "/.well-known/openid-configuration"),
            UseFormPost = formPost,
            SupportsReauthentication = true,
        };

    public static void AddServices(IServiceCollection services, string publicOrigin, StubIdentityProvider idp)
    {
        services.AddSingleton<IExternalProviderSource>(
            new StaticExternalProviderSource(
#if TASSELLI_PROVIDER_TEST
                Definition(DisabledProvider, false) with { Enabled = false },
                Definition(BrokenProvider, false) with { MetadataAddress = new Uri(StubIdentityProvider.Issuer + "/absent/.well-known/openid-configuration") },
#endif
#if TASSELLI_OWN_CALLBACK
                Definition(OwnQueryProvider, false) with { UseOwnCallback = true },
                Definition(OwnFormPostProvider, true) with { UseOwnCallback = true },
#endif
                Definition(QueryProvider, false),
                Definition(FormPostProvider, true)
            )
        );
        services.AddSingleton<IExternalProviderSecretSource, RuntimeSecrets>();
        services.AddSingleton<IExternalLoginIntentStore, RuntimeIntents>();
        services.AddScoped<IExternalLoginCompletion, RuntimeCompletion>();
        services.AddTasselliExternalProviders(new OidcBffOptions(new Uri(publicOrigin)), Driver);
        services.AddTasselliIdentityExternalLogin();

        // Registered after AddTasselliExternalProviders, so this transport is the one the bridge receives.
        Assembly assembly = typeof(ExternalLoginBridge).Assembly;
        Type transport = assembly.GetType("Tasselli.Authentication.OpenIdConnect.ExternalProviderTransport", throwOnError: true)!;
        Type host = assembly.GetType("Tasselli.Authentication.OpenIdConnect.ExternalLoginHost", throwOnError: true)!;
        ConstructorInfo constructor =
            transport.GetConstructor(BindingFlags.Instance | BindingFlags.NonPublic | BindingFlags.Public, [host, typeof(Func<ExternalProviderDriver, HttpMessageHandler>)])
            ?? throw new InvalidOperationException("The runtime transport constructor this host stubs is gone; update the contract host.");
        Func<ExternalProviderDriver, HttpMessageHandler> handler = _ => idp.Handler;
        services.AddSingleton(transport, provider => constructor.Invoke([provider.GetRequiredService(host), handler]));
    }

    public static void Map(WebApplication app, AuthenticationSubject subject)
    {
        // The product's begin routes, called by the BFF with the session's CSRF token.
        app.MapPost(
            "/contract/external/{provider}/begin",
            async (HttpContext http, string provider, ExternalLoginBridge bridge) =>
            {
                OidcLoginContext context;
                try
                {
                    context = TasselliOidcLogin.CreateContext(http, "/done");
                }
                catch (StrongAuthenticationException)
                {
                    http.Response.StatusCode = StatusCodes.Status403Forbidden;
                    return;
                }
                await bridge.BeginAsync(http, new(Tenant, provider), context);
            }
        );
        app.MapPost(
                "/contract/external/{provider}/link",
                (HttpContext http, string provider, ExternalLoginBridge bridge) =>
                    bridge.BeginAsync(http, new(Tenant, provider), new OidcLoginContext("contract-runtime-link", OidcLoginPurpose.Link, "/settings/security"))
            )
            .RequireAuthorization();
        app.MapPost(
                "/contract/external/{provider}/reauth",
                (HttpContext http, string provider, ExternalLoginBridge bridge) =>
                    bridge.BeginAsync(
                        http,
                        new(Tenant, provider),
                        new OidcLoginContext("contract-runtime-reauth", OidcLoginPurpose.Reauthenticate, "/settings/security")
                        {
                            Reauthentication = new(
                                subject,
                                Guid.NewGuid(),
                                new string('a', 64),
                                StubIdentityProvider.Issuer,
                                StubIdentityProvider.ExternalSubject,
                                Convert.ToHexString(RandomNumberGenerator.GetBytes(32)).ToLowerInvariant(),
                                TimeSpan.FromMinutes(2)
                            ),
                        }
                    )
            )
            .RequireAuthorization();
#if TASSELLI_PROVIDER_TEST
        // The two routes of Tasselli's guide for the test of a provider (0.40): the POST begins one or answers 422 with the
        // reason, the GET reads the result for the session that began it.
        app.MapPost(
                "/contract/external/{provider}/test",
                async (HttpContext http, string provider, ExternalLoginBridge bridge) =>
                {
                    ExternalLoginTestStart start = await bridge.BeginTestAsync(http, new(new(Tenant, provider), Owner(http), "/settings/sign-in"));
                    return start.Failed is null ? Results.Ok(new { start.AuthorizationUrl }) : Results.UnprocessableEntity(RuntimeTestView.Of(start.Failed));
                }
            )
            .RequireAuthorization();
        app.MapGet(
                "/contract/external/{provider}/test",
                (HttpContext http, string provider, ExternalLoginBridge bridge) =>
                    bridge.ReadTest(http, new(Tenant, provider), Owner(http)) is { } test ? Results.Ok(RuntimeTestView.Of(test)) : Results.NotFound()
            )
            .RequireAuthorization();
#endif
    }
#if TASSELLI_PROVIDER_TEST

    private static string Owner(HttpContext http) => http.User.FindFirst("tasselli:session_id")?.Value ?? throw new InvalidOperationException("No session.");
#endif
}
#if TASSELLI_PROVIDER_TEST

// The product's own view of a test.
internal sealed record RuntimeTestView(string? Failure, string? ProviderError, string? Name, string? Email, IReadOnlyList<string> Methods)
{
    public static RuntimeTestView Of(ExternalLoginTest test) => new(test.Failure?.ToString(), test.ProviderError, test.DisplayName, test.Email, test.Methods);
}
#endif

internal sealed class RuntimeSecrets : IExternalProviderSecretSource
{
    public Task<string> GetAsync(ExternalProviderBinding provider, CancellationToken cancellationToken) =>
        provider.ClientNamespace == "contract-runtime" && provider.Revision == "1"
            ? Task.FromResult(StubIdentityProvider.RuntimeClientSecret)
            : throw new InvalidOperationException("No secret for this binding.");
}

internal sealed class RuntimeIntents : IExternalLoginIntentStore
{
    private readonly ConcurrentDictionary<string, ExternalLoginIntent> _intents = new();

    public Task CreateAsync(ExternalLoginIntent intent, CancellationToken cancellationToken) =>
        _intents.TryAdd(intent.Id, intent) ? Task.CompletedTask : throw new InvalidOperationException("Duplicate intent.");

    public Task<ExternalLoginIntent?> TryConsumeAsync(
        string intentId,
        ExternalProviderBinding provider,
        string browserBindingHash,
        DateTimeOffset now,
        CancellationToken cancellationToken
    ) =>
        Task.FromResult(
            _intents.TryGetValue(intentId, out ExternalLoginIntent? intent)
            && intent.Provider == provider
            && intent.BrowserBindingHash == browserBindingHash
            && intent.CreatedAt <= now
            && intent.ExpiresAt > now
            && _intents.TryRemove(new KeyValuePair<string, ExternalLoginIntent>(intentId, intent))
                ? intent
                : null
        );
}

// A product completion that owns the link and the reauthentication, as Tasselli's runtime login leaves them to the
// product, and hands every login to Tasselli. It records them in the same counters as the fixed providers' stand-ins.
internal sealed class RuntimeCompletion(IHttpContextAccessor accessor, ContractOidcRecords records) : IExternalLoginCompletion
{
    public Task AuthorizeAsync(ExternalProviderBinding provider, OidcLoginContext context, CancellationToken cancellationToken)
    {
        if (context.Purpose == OidcLoginPurpose.Login)
        {
            TasselliExternalLogin.AuthorizeLogin(context);
        }
        return Task.CompletedTask;
    }

    public async Task CompleteAsync(ValidatedExternalLogin login, CancellationToken cancellationToken)
    {
        switch (login.Intent.Context.Purpose)
        {
            case OidcLoginPurpose.Link:
                records.Admit();
                Interlocked.Increment(ref records.Links);
                return;
            case OidcLoginPurpose.Reauthenticate:
                records.Admit();
                Interlocked.Increment(ref records.Reauthentications);
                return;
            default:
                await TasselliExternalLogin.CompleteLoginAsync(accessor.HttpContext!, login, cancellationToken);
                return;
        }
    }
}
