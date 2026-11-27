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
    public const string ExternalSubject = "external-person-1";

    private readonly RSA _signing = RSA.Create(2048);
    private readonly ConcurrentDictionary<string, IssuedCode> _codes = new();
    private readonly TimeProvider _clock;

    // auth_time follows the host's clock, which the tests move, so a fresh reauthentication reads as fresh there.
    public StubIdentityProvider(TimeProvider clock) => _clock = clock;

    public HttpMessageHandler Handler => new Backchannel(this);

    // What the provider does when the person signs in: checks the authorization request and issues a code for it.
    public string Authorize(Uri authorization)
    {
        Dictionary<string, Microsoft.Extensions.Primitives.StringValues> query = QueryHelpers.ParseQuery(authorization.Query);
        if (
            authorization.GetLeftPart(UriPartial.Path) != Issuer + "/authorize"
            || query["client_id"] != ClientId
            || query["response_type"] != "code"
            || query["code_challenge_method"] != "S256"
        )
        {
            throw new InvalidOperationException("Not an authorization request of this client.");
        }
        string code = Convert.ToHexString(RandomNumberGenerator.GetBytes(16));
        _codes[code] = new(query["nonce"].ToString(), query["code_challenge"].ToString(), query["redirect_uri"].ToString());
        return code;
    }

    private HttpResponseMessage Token(Dictionary<string, Microsoft.Extensions.Primitives.StringValues> form)
    {
        string verifier = form["code_verifier"].ToString();
        if (
            !_codes.TryRemove(form["code"].ToString(), out IssuedCode? code)
            || form["grant_type"] != "authorization_code"
            || form["client_id"] != ClientId
            || form["client_secret"] != ClientSecret
            || form["redirect_uri"] != code.RedirectUri
            || Base64UrlEncoder.Encode(SHA256.HashData(Encoding.ASCII.GetBytes(verifier))) != code.Challenge
        )
        {
            return new(HttpStatusCode.BadRequest) { Content = JsonContent.Create(new { error = "invalid_grant" }) };
        }
        DateTime now = DateTime.UtcNow;
        string token = new JsonWebTokenHandler().CreateToken(
            new SecurityTokenDescriptor
            {
                Issuer = Issuer,
                Audience = ClientId,
                Claims = new Dictionary<string, object>
                {
                    ["sub"] = ExternalSubject,
                    ["nonce"] = code.Nonce,
                    ["email"] = "person@contract.test",
                    ["email_verified"] = true,
                    ["auth_time"] = _clock.GetUtcNow().ToUnixTimeSeconds(),
                },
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

    private sealed record IssuedCode(string Nonce, string Challenge, string RedirectUri);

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
        new("stub", OidcProviderProfile.Google, StubIdentityProvider.ClientId, new Uri(publicOrigin)) { SupportsReauthentication = true };

    public static OidcProvider MicrosoftProvider(string publicOrigin) =>
        new("stub-ms", OidcProviderProfile.Microsoft, StubIdentityProvider.ClientId, new Uri(publicOrigin), MicrosoftTenant);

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
        Task.FromResult<ImmutableArray<string>>(value == subject ? ["stub", "stub-ms"] : []);

    public Task<AccountResolution?> ResolveAsync(OidcExternalIdentity identity, CancellationToken cancellationToken) =>
        Task.FromResult<AccountResolution?>(
            identity.ProviderId is "stub" or "stub-ms" && identity.Subject == StubIdentityProvider.ExternalSubject
                ? new(subject, AccountResolutionStatus.Active)
                : null
        );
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

internal sealed class ContractLoginCompletion(IHttpContextAccessor accessor, ContractOidcRecords records) : IOidcLoginCompletion
{
    public async Task CompleteAsync(ValidatedOidcLogin login, CancellationToken cancellationToken)
    {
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
