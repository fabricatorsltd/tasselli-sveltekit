// The OIDC side of the contract host: a stub identity provider answered in process (discovery, keys and the token
// endpoint through the OpenID Connect handler's backchannel), the product ports Tasselli OIDC login needs, and the
// product's begin route.
using System.Collections.Concurrent;
using System.Collections.Immutable;
using System.Net;
using System.Net.Http.Json;
using System.Security.Cryptography;
using System.Text;
using Tasselli.Application.Security;
using Tasselli.Authentication;
using Tasselli.Application.Security.OpenIdConnect;
using Tasselli.Application.Security.Passwords;
using Tasselli.Application.Security.StrongAuthentication;
using Tasselli.Authentication.AspNetCore;
using Tasselli.Authentication.OpenIdConnect;
using Microsoft.AspNetCore.Authentication.OpenIdConnect;
using Microsoft.AspNetCore.WebUtilities;
using Microsoft.IdentityModel.JsonWebTokens;
using Microsoft.IdentityModel.Tokens;

internal sealed class StubIdentityProvider
{
    public const string Issuer = "https://idp.contract.test";
    public const string ClientId = "contract-client";
    public const string ClientSecret = "contract-client-secret";
    // The client of the runtime providers (Tasselli 0.30 runtime external login), with its own secret.
    public const string RuntimeClientId = "contract-runtime-client";
    public const string RuntimeClientSecret = "contract-runtime-client-secret";
    // The client of the native app: its SDK gets an ID token with an audience of its own.
    public const string NativeClientId = "contract-native-client";
    public const string ExternalSubject = "external-person-1";

    private readonly RSA _signing = RSA.Create(2048);
    private readonly ConcurrentDictionary<string, IssuedCode> _codes = new();
    private readonly TimeProvider _clock;

    // auth_time follows the host's clock, which the tests move, so a fresh reauthentication reads as fresh there.
    public StubIdentityProvider(TimeProvider clock) => _clock = clock;

    public HttpMessageHandler Handler => new Backchannel(this);

    // The external person the next sign-in names: the linked one unless a test asks for an unlinked one, once.
    private string? _nextSubject;

    public void NextSubject(string subject) => Interlocked.Exchange(ref _nextSubject, subject);

    // What the provider does when the person signs in: checks the authorization request and issues a code for it.
    public string Authorize(Uri authorization)
    {
        Dictionary<string, Microsoft.Extensions.Primitives.StringValues> query = QueryHelpers.ParseQuery(authorization.Query);
        if (
            authorization.GetLeftPart(UriPartial.Path) != Issuer + "/authorize"
            || (query["client_id"] != ClientId && query["client_id"] != RuntimeClientId)
            || query["response_type"] != "code"
            // Apple's profile answers by form_post and sends no PKCE challenge; every other one sends S256, the runtime
            // client by query and by form_post alike.
            || (query["client_id"] == ClientId && query.GetValueOrDefault("response_mode") == "form_post" ? query.ContainsKey("code_challenge") : query.GetValueOrDefault("code_challenge_method") != "S256")
        )
        {
            throw new InvalidOperationException("Not an authorization request of this client.");
        }
        string code = Convert.ToHexString(RandomNumberGenerator.GetBytes(16));
        _codes[code] = new(query["client_id"].ToString(), query["nonce"].ToString(), query.GetValueOrDefault("code_challenge").ToString(), query["redirect_uri"].ToString(), Interlocked.Exchange(ref _nextSubject, null) ?? ExternalSubject);
        return code;
    }

    // What the provider's native SDK hands the app: an ID token with the nonce it was given. Its times follow the host's
    // clock, which Tasselli's native validator reads.
    public string NativeToken(string nonce)
    {
        DateTime now = _clock.GetUtcNow().UtcDateTime;
        return new JsonWebTokenHandler().CreateToken(
            new SecurityTokenDescriptor
            {
                Issuer = Issuer,
                Audience = NativeClientId,
                Claims = new Dictionary<string, object>
                {
                    ["sub"] = ExternalSubject,
                    ["nonce"] = nonce,
                    ["email"] = "person@contract.test",
                    ["email_verified"] = true,
                },
                IssuedAt = now,
                NotBefore = now,
                Expires = now.AddMinutes(5),
                SigningCredentials = new SigningCredentials(new RsaSecurityKey(_signing) { KeyId = "contract-key" }, SecurityAlgorithms.RsaSha256),
            }
        );
    }

    private HttpResponseMessage Token(Dictionary<string, Microsoft.Extensions.Primitives.StringValues> form)
    {
        string verifier = form.GetValueOrDefault("code_verifier").ToString();
        if (
            !_codes.TryRemove(form["code"].ToString(), out IssuedCode? code)
            || form["grant_type"] != "authorization_code"
            || form["client_id"] != code.ClientId
            || form["client_secret"] != (code.ClientId == RuntimeClientId ? RuntimeClientSecret : ClientSecret)
            || form["redirect_uri"] != code.RedirectUri
            || (code.Challenge.Length == 0 ? verifier.Length != 0 : Base64UrlEncoder.Encode(SHA256.HashData(Encoding.ASCII.GetBytes(verifier))) != code.Challenge)
        )
        {
            return new(HttpStatusCode.BadRequest) { Content = JsonContent.Create(new { error = "invalid_grant" }) };
        }
        DateTime now = DateTime.UtcNow;
        var claims = new Dictionary<string, object>
        {
            ["sub"] = code.Subject,
            ["nonce"] = code.Nonce,
            ["email"] = "person@contract.test",
            ["email_verified"] = true,
            ["auth_time"] = _clock.GetUtcNow().ToUnixTimeSeconds(),
        };
#if TASSELLI_PROVIDER_TEST
        if (code.ClientId == RuntimeClientId)
        {
            claims["name"] = "Ada Example";
            claims["amr"] = new[] { "pwd", "mfa" };
        }
#endif
        string token = new JsonWebTokenHandler().CreateToken(
            new SecurityTokenDescriptor
            {
                Issuer = Issuer,
                Audience = code.ClientId,
                Claims = claims,
                IssuedAt = now,
                NotBefore = now,
                Expires = now.AddMinutes(5),
                SigningCredentials = new SigningCredentials(new RsaSecurityKey(_signing) { KeyId = "contract-key" }, SecurityAlgorithms.RsaSha256),
            }
        );
        return Json(new { id_token = token, access_token = "provider-access-token", token_type = "Bearer", expires_in = 300 });
    }

    private object Discovery() =>
        new
        {
            issuer = Issuer,
            authorization_endpoint = Issuer + "/authorize",
            token_endpoint = Issuer + "/token",
            jwks_uri = Issuer + "/keys",
            response_types_supported = new[] { "code" },
            subject_types_supported = new[] { "public" },
            id_token_signing_alg_values_supported = new[] { "RS256" },
        };

    private object Keys()
    {
        JsonWebKey key = JsonWebKeyConverter.ConvertFromRSASecurityKey(
            new RsaSecurityKey(_signing.ExportParameters(false)) { KeyId = "contract-key" }
        );
        return new { keys = new[] { new { kty = key.Kty, kid = key.Kid, use = "sig", alg = "RS256", n = key.N, e = key.E } } };
    }

    private static HttpResponseMessage Json(object value) => new(HttpStatusCode.OK) { Content = JsonContent.Create(value) };

    private sealed record IssuedCode(string ClientId, string Nonce, string Challenge, string RedirectUri, string Subject);

    private sealed class Backchannel(StubIdentityProvider provider) : HttpMessageHandler
    {
        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
        {
            string? path = request.RequestUri?.GetLeftPart(UriPartial.Path);
            if (path == Issuer + "/.well-known/openid-configuration")
            {
                return Json(provider.Discovery());
            }
            if (path == Issuer + "/keys")
            {
                return Json(provider.Keys());
            }
            if (path == Issuer + "/token" && request.Method == HttpMethod.Post && request.Content is not null)
            {
                string body = await request.Content.ReadAsStringAsync(cancellationToken);
                return provider.Token(QueryHelpers.ParseQuery(body));
            }
            return new(HttpStatusCode.NotFound);
        }
    }
}

internal static class ContractOidc
{
    // A single-tenant Microsoft profile (a tenant Guid): Tasselli's multi-tenant issuer rules do not apply, so the
    // synthetic provider stands in for it as it does for Google.
    public const string MicrosoftTenant = "6f1c2d3e-4a5b-4c6d-8e7f-90a1b2c3d4e5";

    public static OidcProvider Provider(string publicOrigin) =>
        new("stub", OidcProviderProfile.Google, StubIdentityProvider.ClientId, new Uri(publicOrigin))
        {
            SupportsReauthentication = true,
            NativeClients = [new OidcNativeClient("ios", [StubIdentityProvider.NativeClientId])],
        };

    public static OidcProvider MicrosoftProvider(string publicOrigin) =>
        new("stub-ms", OidcProviderProfile.Microsoft, StubIdentityProvider.ClientId, new Uri(publicOrigin), MicrosoftTenant);

    // Apple's profile: a cross-site form_post callback and no PKCE. The synthetic provider stands in for Apple's
    // authority as it does for Google's.
    public static OidcProvider AppleProvider(string publicOrigin) =>
        new("stub-apple", OidcProviderProfile.Apple, StubIdentityProvider.ClientId, new Uri(publicOrigin));

    public static void AddServices(IServiceCollection services, OidcProvider[] providers, StubIdentityProvider idp, AuthenticationSubject subject)
    {
        services.AddSingleton<IOidcLoginIntentStore, ContractIntents>();
        services.AddSingleton<IOidcClientSecretSource, ContractSecrets>();
        services.AddSingleton<ILoginProviderLinks>(new ContractLinks(subject));
        services.AddSingleton<ContractOidcRecords>();
        services.AddHttpContextAccessor();
        services.AddScoped<IOidcLoginCompletion, ContractLoginCompletion>();
        services.AddScoped<IOidcReauthenticationAuthority, ContractReauthentication>();
        services.AddTasselliOidc(providers);
        foreach (OidcProvider provider in providers)
        {
            services.Configure<OpenIdConnectOptions>(
                provider.Scheme,
                options =>
                {
                    options.Authority = StubIdentityProvider.Issuer;
                    options.MetadataAddress = StubIdentityProvider.Issuer + "/.well-known/openid-configuration";
                    options.TokenValidationParameters.ValidIssuer = StubIdentityProvider.Issuer;
                    options.Backchannel = new HttpClient(idp.Handler);
                }
            );
        }
        services.AddTasselliIdentityOidcLogin();
    }
}

// The two routes of a sign-in with a provider's native SDK, as the Kit's ceremonies guide gives them.
internal static class ContractNativeLogin
{
    public static void Map(WebApplication app, OidcProvider provider, StubIdentityProvider idp)
    {
        app.MapPost(
            "/contract/oidc/native/begin",
            async (HttpContext http, OidcLoginBridge bridge) =>
            {
                OidcLoginContext context;
                try
                {
                    context = TasselliOidcLogin.CreateContext(http, "/");
                }
                catch (StrongAuthenticationException)
                {
                    return Results.StatusCode(StatusCodes.Status403Forbidden);
                }
                OidcNativeChallenge challenge = await bridge.BeginNativeAsync(http, provider, clientId: "ios", context, clientBinding: context.ContextId);
                return Results.Ok(new { challengeId = challenge.Id, challenge.Nonce, challenge.ExpiresAt });
            }
        );
        app.MapPost(
            "/contract/oidc/native/complete",
            async (OidcNativeTokenExchange exchange, HttpContext http, OidcLoginBridge bridge) =>
            {
                OidcLoginContext context;
                try
                {
                    context = TasselliOidcLogin.CreateContext(http, "/");
                }
                catch (StrongAuthenticationException)
                {
                    return Results.StatusCode(StatusCodes.Status403Forbidden);
                }
                try
                {
                    await bridge.CompleteNativeAsync(http, provider, clientId: "ios", exchange, clientBinding: context.ContextId);
                }
                catch (InvalidOperationException error) when (error.Message == "Authentication.ExternalRejected")
                {
                    return Results.Json(new { code = error.Message }, statusCode: StatusCodes.Status400BadRequest);
                }
                return Results.NoContent();
            }
        );
        // Test control: the app shell's sheet, which signs the person in and returns an ID token for the nonce.
        app.MapPost("/contract/test/idp/native", (IdpNativeSignIn signIn) => Results.Ok(new { idToken = idp.NativeToken(signIn.Nonce) }));
    }
}

internal sealed record IdpNativeSignIn(string Nonce);

internal sealed class ContractIntents : IOidcLoginIntentStore
{
    private readonly ConcurrentDictionary<string, OidcLoginIntent> _intents = new();

    public Task CreateAsync(OidcLoginIntent intent, CancellationToken cancellationToken) =>
        _intents.TryAdd(intent.Id, intent) ? Task.CompletedTask : throw new InvalidOperationException("Duplicate intent.");

    public Task<OidcLoginIntent?> TryConsumeAsync(
        string intentId,
        string providerId,
        string browserBindingHash,
        DateTimeOffset now,
        CancellationToken cancellationToken
    ) =>
        Task.FromResult(
            _intents.TryGetValue(intentId, out OidcLoginIntent? intent)
            && intent.ProviderId == providerId
            && intent.BrowserBindingHash == browserBindingHash
            && intent.CreatedAt <= now
            && intent.ExpiresAt > now
            && _intents.TryRemove(new KeyValuePair<string, OidcLoginIntent>(intentId, intent))
                ? intent
                : null
        );
}

internal sealed class ContractSecrets : IOidcClientSecretSource
{
    public Task<string> GetAsync(string providerId, CancellationToken cancellationToken) =>
        Task.FromResult(StubIdentityProvider.ClientSecret);
}

internal sealed class ContractLinks(AuthenticationSubject subject) : ILoginProviderLinks
{
    public Task<ImmutableArray<string>> ListLinkedProvidersAsync(AuthenticationSubject value, CancellationToken cancellationToken) =>
#if TASSELLI_PROVIDER_REAUTH
        value == ContractProviderReauthentication.Person ? Task.FromResult<ImmutableArray<string>>(["stub"]) :
#endif
        Task.FromResult<ImmutableArray<string>>(value == subject ? ["stub", "stub-ms", "stub-apple"] : []);

    public Task<AccountResolution?> ResolveAsync(OidcExternalIdentity identity, CancellationToken cancellationToken) =>
#if TASSELLI_PROVIDER_REAUTH
        identity.ProviderId == "stub" && identity.Subject == ContractDefaults.ProviderOnlyExternalSubject
            ? Task.FromResult<AccountResolution?>(new(ContractProviderReauthentication.Person, AccountResolutionStatus.Active)) :
#endif
        Task.FromResult<AccountResolution?>(
            // A runtime provider's id is Tasselli's LinkProviderId (external. and a hash of its namespace).
            (identity.ProviderId is "stub" or "stub-ms" or "stub-apple" || identity.ProviderId.StartsWith("external.", StringComparison.Ordinal))
                && identity.Subject == StubIdentityProvider.ExternalSubject
                ? new(subject, AccountResolutionStatus.Active)
                : null
        );
#if TASSELLI_PROVIDER_REAUTH

    // The stored link Tasselli 0.33's provider reauthentication asks the provider to answer: the stub provider only.
    public Task<LoginProviderLink?> FindLinkAsync(AuthenticationSubject value, string providerId, CancellationToken cancellationToken) =>
        Task.FromResult<LoginProviderLink?>(
            providerId != "stub" ? null
            : value == subject ? new(StubIdentityProvider.Issuer, StubIdentityProvider.ExternalSubject)
            : value == ContractProviderReauthentication.Person ? new(StubIdentityProvider.Issuer, ContractDefaults.ProviderOnlyExternalSubject)
            : null
        );
#endif
}

// Product stand-ins for the purposes Tasselli finishes during the callback: what a product records for a link and a
// reauthentication, and a switch that makes the next one fail.
internal sealed class ContractOidcRecords
{
    private int _refuseNext;

    public int Links;
    public int Reauthentications;

    public void RefuseNext() => Interlocked.Exchange(ref _refuseNext, 1);

    public void Admit()
    {
        if (Interlocked.Exchange(ref _refuseNext, 0) == 1)
        {
            throw new InvalidOperationException("Refused by the product.");
        }
    }
}

internal sealed class ContractLoginCompletion(IHttpContextAccessor accessor, ContractOidcRecords records, ContractBridge bridge) : IOidcLoginCompletion
{
    public async Task CompleteAsync(ValidatedOidcLogin login, CancellationToken cancellationToken)
    {
        if (login.Intent.Context.ContextId.StartsWith("bridge-", StringComparison.Ordinal))
        {
            bridge.Complete(login);
            return;
        }
        if (login.Intent.Context.Purpose == OidcLoginPurpose.Link)
        {
            records.Admit();
            Interlocked.Increment(ref records.Links);
            return;
        }
        await TasselliOidcLogin.CompleteLoginAsync(accessor.HttpContext!, login, cancellationToken);
    }
}

internal sealed class ContractReauthentication(ContractOidcRecords records) : IOidcReauthenticationAuthority
{
    public Task AuthorizeAsync(OidcReauthenticationContext context, CancellationToken cancellationToken) => Task.CompletedTask;

    public Task CompleteAsync(ValidatedOidcReauthentication verification, CancellationToken cancellationToken)
    {
        records.Admit();
        Interlocked.Increment(ref records.Reauthentications);
        return Task.CompletedTask;
    }
}

// A product bridge stand-in, not Tasselli behaviour: a continuation issued by a prepare route and bound to the browser
// client, an OIDC begin that takes it, a completion that records whether the external person is linked, a resume that
// signs the linked person in or asks for a registration, and an external registration finished with a mailed code.
internal sealed class ContractBridge(AuthenticationSubject linked, ContractSignUps outbox)
{
    public const string ReturnPath = "/contract/bridge/return";
    private readonly Lock _gate = new();
    private readonly Dictionary<string, Flow> _byToken = [];
    private readonly Dictionary<string, Flow> _byId = [];

    public int Registrations;

    public sealed class Flow
    {
        public required string Id;
        public required string Provider;
        public required string Client;
        public required DateTimeOffset ExpiresAt;
        public string Kind = "prepared";
        public bool Link;
        public AuthenticationSubject? Subject;
        public string? Username;
        public string? Code;
    }

    public static string ClientKey(SessionClient client) =>
        Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes($"{(int)client.Profile}\0{client.ClientId}\0{client.Binding}")));

    public string Prepare(string provider, SessionClient client, DateTimeOffset now, bool link = false)
    {
        string token = Base64UrlEncoder.Encode(RandomNumberGenerator.GetBytes(32));
        var flow = new Flow { Id = "bridge-" + Guid.NewGuid().ToString("N"), Provider = provider, Client = ClientKey(client), ExpiresAt = now.AddMinutes(10), Link = link };
        lock (_gate)
        {
            _byToken[token] = flow;
            _byId[flow.Id] = flow;
        }
        return token;
    }

    // The flow of a continuation, for this client only and before it expires.
    public Flow? Find(string? token, SessionClient client, DateTimeOffset now)
    {
        lock (_gate)
        {
            return token is not null && _byToken.TryGetValue(token, out Flow? flow) && flow.Client == ClientKey(client) && flow.ExpiresAt > now && flow.Kind != "consumed" ? flow : null;
        }
    }

    public void Complete(ValidatedOidcLogin login)
    {
        lock (_gate)
        {
            if (!_byId.TryGetValue(login.Intent.Context.ContextId, out Flow? flow) || flow.Kind != "begun" || flow.Provider != login.Intent.ProviderId || login.Identity.ProviderId != flow.Provider)
            {
                throw new InvalidOperationException("No bridge flow for this callback.");
            }
            if (flow.Link)
            {
                if (login.Intent.Context.Purpose != OidcLoginPurpose.Link)
                {
                    throw new InvalidOperationException("A link flow finished as another purpose.");
                }
                flow.Kind = "linked";
            }
            else if (login.Identity.Subject == StubIdentityProvider.ExternalSubject)
            {
                flow.Kind = "ready";
                flow.Subject = linked;
            }
            else
            {
                flow.Kind = "register";
            }
        }
    }

    public void Mark(Flow flow, string kind)
    {
        lock (_gate)
        {
            flow.Kind = kind;
        }
    }

    public void Register(Flow flow, string username)
    {
        string code = RandomNumberGenerator.GetInt32(100_000, 1_000_000).ToString(System.Globalization.CultureInfo.InvariantCulture);
        lock (_gate)
        {
            flow.Username = username;
            flow.Code = code;
        }
        outbox.MailCode(username, code);
    }

    public AuthenticationSubject? Redeem(Flow flow, string? code)
    {
        lock (_gate)
        {
            if (flow.Kind != "register" || flow.Code is null || code is null || !CryptographicOperations.FixedTimeEquals(Encoding.UTF8.GetBytes(flow.Code), Encoding.UTF8.GetBytes(code)))
            {
                return null;
            }
            flow.Kind = "consumed";
            Registrations++;
            return new AuthenticationSubject(ContractDefaults.Authority, Guid.NewGuid());
        }
    }
}

internal sealed record BridgeBegin(string? Token);

internal sealed record BridgeResume(string? Token, string? RequestId);

internal sealed record BridgeRegistration(string? Continuation, string? Username);

internal sealed record BridgeCompletion(string? Continuation, string? Token, string? RequestId);

internal static class ContractBridgeRoutes
{
    public static void Map(WebApplication app, ContractBridge bridge, OidcProvider[] providers)
    {
        IResult Refused() => Results.Json(Envelope.Failure("Authentication.InvalidProof"), statusCode: StatusCodes.Status400BadRequest);
        OidcProvider? Provider(string id) => providers.FirstOrDefault(provider => provider.Id == id);

        app.MapPost(
            "/contract/bridge/{provider}/prepare",
            (string provider, HttpContext http, SessionHttpTransport transport, TimeProvider clock) =>
            {
                if (Provider(provider) is null)
                {
                    return Results.NotFound();
                }
                SessionClient client = transport.ReadCurrent(http);
                transport.ValidateBrowserWrite(http, client);
                return Results.Ok(new { continuation = bridge.Prepare(provider, client, clock.GetUtcNow()) });
            }
        );
        // A signed-in prepare for a link, as a product's link route issues one.
        app.MapPost(
                "/contract/bridge/{provider}/link",
                (string provider, HttpContext http, SessionHttpTransport transport, TimeProvider clock) =>
                {
                    if (Provider(provider) is null)
                    {
                        return Results.NotFound();
                    }
                    SessionClient client = transport.ReadCurrent(http);
                    transport.ValidateBrowserWrite(http, client);
                    return Results.Ok(new { continuation = bridge.Prepare(provider, client, clock.GetUtcNow(), link: true) });
                }
            )
            .RequireAuthorization();
        app.MapPost(
            "/contract/bridge/{provider}/begin",
            async (string provider, HttpContext http, SessionHttpTransport transport, OidcLoginBridge oidc, TimeProvider clock) =>
            {
                SessionClient client = transport.ReadCurrent(http);
                transport.ValidateBrowserWrite(http, client);
                BridgeBegin? input = await http.Request.ReadFromJsonAsync<BridgeBegin>();
                ContractBridge.Flow? flow = bridge.Find(input?.Token, client, clock.GetUtcNow());
                if (flow is null || flow.Provider != provider || flow.Kind != "prepared" || Provider(provider) is not { } chosen)
                {
                    http.Response.StatusCode = StatusCodes.Status400BadRequest;
                    return;
                }
                bridge.Mark(flow, "begun");
                await oidc.BeginAsync(http, chosen, new OidcLoginContext(flow.Id, flow.Link ? OidcLoginPurpose.Link : OidcLoginPurpose.Login, ContractBridge.ReturnPath));
            }
        );
        app.MapPost(
            "/contract/bridge/resume",
            async (HttpContext http, SessionHttpTransport transport, LoginFlowService logins, IStrongAuthenticationStore store, TimeProvider clock) =>
            {
                SessionClient client = transport.ReadCurrent(http);
                transport.ValidateBrowserWrite(http, client);
                BridgeResume? input = await http.Request.ReadFromJsonAsync<BridgeResume>();
                ContractBridge.Flow? flow = bridge.Find(input?.Token, client, clock.GetUtcNow());
                if (flow is { Kind: "linked" })
                {
                    // As a product writes it: the link is saved and the flow consumed, then the status with a null proof.
                    bridge.Mark(flow, "consumed");
                    return Results.Ok(new { status = "linked", proof = (string?)null });
                }
                if (flow is { Kind: "register" })
                {
                    // As a product writes it: the status with its nullable proof, null for a registration.
                    return Results.Ok(new { status = "registration-required", proof = (string?)null });
                }
                if (flow is not { Kind: "ready", Subject: { } subject } || input?.RequestId is not { Length: > 0 } requestId)
                {
                    return Refused();
                }
                bridge.Mark(flow, "consumed");
                return LoginValue(http, transport, await StartAsync(http, logins, store, clock, client, subject, requestId));
            }
        );
        app.MapPost(
            "/contract/bridge/registration",
            async (HttpContext http, SessionHttpTransport transport, TimeProvider clock) =>
            {
                SessionClient client = transport.ReadCurrent(http);
                transport.ValidateBrowserWrite(http, client);
                BridgeRegistration? input = await http.Request.ReadFromJsonAsync<BridgeRegistration>();
                ContractBridge.Flow? flow = bridge.Find(input?.Continuation, client, clock.GetUtcNow());
                if (flow is not { Kind: "register" } || input?.Username is not { Length: > 3 } username)
                {
                    return Refused();
                }
                bridge.Register(flow, username);
                return Results.Accepted();
            }
        );
        app.MapPost(
            "/contract/bridge/registration/complete",
            async (HttpContext http, SessionHttpTransport transport, LoginFlowService logins, IStrongAuthenticationStore store, TimeProvider clock) =>
            {
                SessionClient client = transport.ReadCurrent(http);
                transport.ValidateBrowserWrite(http, client);
                BridgeCompletion? input = await http.Request.ReadFromJsonAsync<BridgeCompletion>();
                ContractBridge.Flow? flow = bridge.Find(input?.Continuation, client, clock.GetUtcNow());
                if (flow is null || input?.RequestId is not { Length: > 0 } requestId || bridge.Redeem(flow, input.Token) is not { } subject)
                {
                    return Refused();
                }
                return LoginValue(http, transport, await StartAsync(http, logins, store, clock, client, subject, requestId));
            }
        );
        app.MapGet("/contract/test/bridge", () => Results.Ok(new { registrations = bridge.Registrations }));
    }

    private static async Task<LoginStep> StartAsync(HttpContext http, LoginFlowService logins, IStrongAuthenticationStore store, TimeProvider clock, SessionClient client, AuthenticationSubject subject, string requestId)
    {
        AuthenticationAccount account = await store.ReadAsync(subject, http.RequestAborted) ?? AuthenticationRules.Empty(subject);
        return await logins.StartAsync(
            subject,
            LoginMethods.ExternalProvider,
            clock.GetUtcNow(),
            new(account.SecurityVersion, account.SessionVersion, account.CredentialVersion),
            new LoginStart(client, requestId),
            http.RequestAborted
        );
    }

    // The product's login answer, flat as Tasselli's browser login routes write it.
    private static IResult LoginValue(HttpContext http, SessionHttpTransport transport, LoginStep step)
    {
        if (step.Status == LoginStepStatus.SecondFactorRequired)
        {
            return Results.Ok(new { status = "secondFactorRequired", continuation = step.Continuation, methods = new[] { "totp" }, expiresAt = step.ExpiresAt });
        }
        SessionGrant grant = step.Grant ?? throw new InvalidOperationException("No grant.");
        transport.WriteGrant(http, grant);
        SessionState session = grant.Session;
        return Results.Ok(
            new
            {
                status = "signedIn",
                session = new
                {
                    session.Id,
                    UserId = session.Authentication.Subject.UserId.ToString("D"),
                    session.Authentication.Subject.Authority,
                    session.Authentication.Assurance,
                    session.Authentication.AuthenticatedAt,
                    session.AbsoluteExpiresAt,
                },
                csrfToken = transport.CreateCsrf(new(session.Profile, session.ClientId, grant.Binding)),
            }
        );
    }
}
