// A minimal Tasselli 0.32.0 host for the Kit's contract test (a 0.30 or 0.29 build leaves the later parts out): the
// browser session routes, the identity, login and password routes, one seeded person, two product writes that need a
// step-up, a product sign-up whose email address is confirmed by an emailed link (a one-time intent), Tasselli's
// password reset for a second seeded person, a third seeded person for the session-scoped cancel, a fourth for
// second-factor logins, a fifth for passkey sign-ins, the honeypot middleware for the hits the BFF forwards, from 0.30
// the email confirmation and runtime external login stand-ins and, from 0.32, the realtime test hub and the
// notification inbox, hub and unsubscribe route, from 0.33, Tasselli's provider reauthentication for a provider-only
// person, from 0.34, conditional access with a zone over the test address and the action confirmation
// registration, from 0.35, document presence with its hub and two people who see each other and, from 0.36, the fresh
// factor for account changes in a run of its own and, from 0.39, the QR approval with the device key in another. On every
// version it also takes and gives files. Every mail is
// synthetic and kept in memory. It listens on plain HTTP on the loopback address and stands in for a TLS-terminating
// proxy itself, because Tasselli's browser routes require HTTPS. Never deploy it: the clock route moves its time for everyone.
using System.Collections.Immutable;
using System.Security.Cryptography;
using Tasselli.Application.Security;
using Tasselli.Application.Security.Detection;
using Tasselli.Application.Security.Passwords;
using Tasselli.Application.Security.StrongAuthentication;
using Tasselli.Authentication;
using Tasselli.Authentication.AspNetCore;
using Tasselli.Authentication.EntityFrameworkCore;
using Tasselli.Authentication.OpenIdConnect;
using Tasselli.Application.Security.OpenIdConnect;
using Tasselli.Application.Security.OneTimeIntents;
using Tasselli.Infrastructure.Security;
using Tasselli.Detection.AspNetCore;
using Tasselli.Kernel.AspNetCore;
using Tasselli.Kernel.Common;
using Microsoft.EntityFrameworkCore;
#if TASSELLI_NOTIFICATIONS
using Tasselli.Infrastructure.Notifications;
#endif
#if TASSELLI_WEBHOOKS
using Tasselli.Webhooks.EntityFrameworkCore;
#endif

string Setting(string name) =>
    Environment.GetEnvironmentVariable(name) is { Length: > 0 } value
        ? value
        : throw new InvalidOperationException($"{name} is not set.");

string publicOrigin = Setting("CONTRACT_PUBLIC_ORIGIN");
string bffSecret = Setting("CONTRACT_BFF_SECRET");
string database = Setting("CONTRACT_DATABASE");
string login = Setting("CONTRACT_LOGIN");
string password = Setting("CONTRACT_PASSWORD");
var subject = new AuthenticationSubject(ContractDefaults.Authority, ContractDefaults.UserId);
var resetSubject = new AuthenticationSubject(ContractDefaults.Authority, ContractDefaults.ResetUserId);
var tabsSubject = new AuthenticationSubject(ContractDefaults.Authority, ContractDefaults.TabsUserId);
var factorSubject = new AuthenticationSubject(ContractDefaults.Authority, ContractDefaults.FactorUserId);
var passkeySubject = new AuthenticationSubject(ContractDefaults.Authority, ContractDefaults.PasskeyUserId);
var raiseSubject = new AuthenticationSubject(ContractDefaults.Authority, ContractDefaults.RaiseUserId);
var keepSubject = new AuthenticationSubject(ContractDefaults.Authority, ContractDefaults.KeepUserId);
var inboxSubject = new AuthenticationSubject(ContractDefaults.Authority, ContractDefaults.InboxUserId);
var streamSubject = new AuthenticationSubject(ContractDefaults.Authority, ContractDefaults.StreamUserId);
var mailSubject = new AuthenticationSubject(ContractDefaults.Authority, ContractDefaults.MailUserId);
var rememberSubject = new AuthenticationSubject(ContractDefaults.Authority, ContractDefaults.RememberUserId);
var filesSubject = new AuthenticationSubject(ContractDefaults.Authority, ContractDefaults.FilesUserId);
var webSubject = new AuthenticationSubject(ContractDefaults.Authority, ContractDefaults.WebUserId);
var presenceASubject = new AuthenticationSubject(ContractDefaults.Authority, ContractDefaults.PresenceAUserId);
var presenceBSubject = new AuthenticationSubject(ContractDefaults.Authority, ContractDefaults.PresenceBUserId);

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
services.AddSingleton<IAuthenticationAccountResolver>(
    new ContractAccounts(new Dictionary<string, AuthenticationSubject>(StringComparer.OrdinalIgnoreCase)
    {
        [login] = subject,
        [ContractDefaults.ResetLogin] = resetSubject,
        [ContractDefaults.TabsLogin] = tabsSubject,
        [ContractDefaults.FactorLogin] = factorSubject,
        [ContractDefaults.PasskeyLogin] = passkeySubject,
        [ContractDefaults.RaiseLogin] = raiseSubject,
        [ContractDefaults.KeepLogin] = keepSubject,
        [ContractDefaults.InboxLogin] = inboxSubject,
        [ContractDefaults.StreamLogin] = streamSubject,
        [ContractDefaults.MailLogin] = mailSubject,
        [ContractDefaults.RememberLogin] = rememberSubject,
        [ContractDefaults.FilesLogin] = filesSubject,
        [ContractDefaults.WebLogin] = webSubject,
        [ContractDefaults.PresenceALogin] = presenceASubject,
        [ContractDefaults.PresenceBLogin] = presenceBSubject,
    })
);
services.AddSingleton<ContractProfiles>();
services.AddSingleton<IAuthenticationFactsSource, ContractFacts>();
services.AddStrongAuthentication(options =>
{
    options.Authority = ContractDefaults.Authority;
    options.Issuer = "Contract";
    options.Methods =
        StrongAuthenticationMethods.Primary
        | StrongAuthenticationMethods.Totp
        | StrongAuthenticationMethods.Recovery
        | StrongAuthenticationMethods.Passkey;
    // Outlives a lapsed access token, so a held proof is still good after the refresh it causes.
    options.CompletionLifetime = TimeSpan.FromMinutes(3);
});
services.AddStrongAuthenticationStore<ContractContext>();
services.AddTasselliActionLimiter<ContractContext>(options =>
    options.PartitionKey = [.. RandomNumberGenerator.GetBytes(32)]
);
services.AddTasselliPasswordStore<ContractContext>();
services.AddTasselliOneTimeIntents();
services.AddTasselliOneTimeIntentStore<ContractContext>();
var signUps = new ContractSignUps(publicOrigin);
services.AddSingleton(signUps);
services.AddSingleton<IPasswordResetMailer>(new ContractResetMailer(signUps, ContractDefaults.ResetLogin, resetSubject));
services.AddSingleton<IEmailLinkLoginMailer>(new ContractLoginLinkMailer(signUps, ContractDefaults.ResetLogin, resetSubject));
var writeRefusal = new ContractWriteRefusal();
services.AddSingleton(writeRefusal);
services.AddTasselliPasswordWriteParticipant<ContractContext, ContractRefusingParticipant>();
services.AddInteractiveSessions(options =>
{
    options.Authority = ContractDefaults.Authority;
    options.ApplicationId = ContractDefaults.ApplicationId;
    // With one minute the notification stream and prepare renew at every admission (below 90 seconds), which the access
    // policy refuses from outside the zone: the run of that policy keeps Tasselli's own five.
    options.AccessLifetime = TimeSpan.FromMinutes(Environment.GetEnvironmentVariable("CONTRACT_EVERY_REQUEST") == "1" ? 5 : 1);
    // The suite signs the same person in from many browsers; the default cap would refuse the later ones.
    options.MaximumSessions = 100;
});
services.AddAuthentication(InteractiveSessionDefaults.Scheme);
services.AddAuthorization();
#if TASSELLI_REALTIME
ContractRealtime.AddServices(services);
#endif
#if TASSELLI_NOTIFICATIONS
ContractNotifications.AddServices(services, publicOrigin);
#endif
#if TASSELLI_PRESENCE
ContractPresence.AddServices(services);
#endif
#if TASSELLI_WEBHOOKS
ContractWebhooks.AddServices(services);
#endif
#if TASSELLI_SEARCH
ContractSearch.AddServices(services);
#endif
#if TASSELLI_WORKFLOWS
ContractWorkflows.AddServices(services);
#endif
// The user agent a login sends is recorded, so the session list shows the browser the BFF forwards.
services.AddTasselliSessionHttp(options =>
{
    options.BrowserOrigins = [publicOrigin];
    options.CaptureUserAgent = true;
});
services.AddTasselliIdentity(options =>
{
    options.ElevationLifetime = TimeSpan.FromMinutes(5);
    options.LoginMethods |= LoginMethods.ExternalProvider | LoginMethods.EmailLink | LoginMethods.Passkey;
    options.EmailLink.MinimumDuration = TimeSpan.Zero;
    // Reset links for the second person; limits far above what the test sends, and the shortest lifetime Tasselli allows.
    // Several synthetic browsers share one account and network during the suite.
    options.Password.LoginPairLimit = new(TimeSpan.FromMinutes(15), 100);
    options.Password.ReauthSubjectLimits = [new(TimeSpan.FromMinutes(1), 100), new(TimeSpan.FromDays(1), 200)];
    options.Password.ResetEnabled = true;
    options.Password.ResetLifetime = TimeSpan.FromMinutes(5);
    options.Password.ResetPairLimit = new(TimeSpan.FromHours(1), 1000);
    options.Password.ResetLoginLimits = [new(TimeSpan.FromHours(1), 1000)];
    options.Password.ResetAccountLimits = [new(TimeSpan.FromHours(1), 1000)];
    options.Password.ResetNetworkLimit = new(TimeSpan.FromHours(1), 1000);
    options.Password.ResetMinimumDuration = TimeSpan.Zero;
#if TASSELLI_ACCOUNT_CHANGE
    // The account change run (Tasselli 0.36, CONTRACT_ACCOUNT_CHANGE=1): every account change takes a fresh factor.
    if (Environment.GetEnvironmentVariable("CONTRACT_ACCOUNT_CHANGE") == "1")
    {
        options.AccountChange.Mode = AccountChangeMode.FreshFactor;
    }
#endif
});
// WebAuthn for the public origin; the test signs as a synthetic authenticator.
services.AddNativePasskeys(options =>
{
    options.RelyingPartyId = new Uri(publicOrigin).Host;
    options.Origins = [publicOrigin];
});
#if TASSELLI_EMAIL_CODES
ContractEmailCodes.AddServices(services);
#endif
var idp = new StubIdentityProvider(clock);
OidcProvider provider = ContractOidc.Provider(publicOrigin);
OidcProvider microsoftProvider = ContractOidc.MicrosoftProvider(publicOrigin);
OidcProvider appleProvider = ContractOidc.AppleProvider(publicOrigin);
ContractOidc.AddServices(services, [provider, microsoftProvider, appleProvider], idp, subject);
#if TASSELLI_PROVIDER_REAUTH
ContractProviderReauthentication.AddServices(services, provider);
#endif
#if TASSELLI_RUNTIME_LOGIN
ContractRuntimeLogin.AddServices(services, publicOrigin, idp);
#endif
#if TASSELLI_ACCESS
ContractAccess.AddServices(services, bffSecret);
#endif
#if TASSELLI_ACTION_CONFIRMATION
ContractActionConfirmation.AddServices(services);
#endif
#if TASSELLI_DEVICE_KEY_APPROVAL
ContractDeviceKeyApproval.AddServices(services);
#endif
var bridgeFlows = new ContractBridge(subject, signUps);
services.AddSingleton(bridgeFlows);
// The honeypot middleware's signals, kept in memory instead of the alert pipeline, so the test reads what the host
// recorded for a hit the BFF forwarded.
var honeypotSignals = new RecordedSignals();
services.AddSingleton<ISecuritySignalWriter>(honeypotSignals);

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
    await scope
        .ServiceProvider.GetRequiredService<PasswordCredentialService>()
        .SetPasswordAsync(resetSubject, password, "contract:seed", FactorChangeSessionEffect.Preserve);
    await scope
        .ServiceProvider.GetRequiredService<PasswordCredentialService>()
        .SetPasswordAsync(tabsSubject, password, "contract:seed", FactorChangeSessionEffect.Preserve);
    await scope
        .ServiceProvider.GetRequiredService<PasswordCredentialService>()
        .SetPasswordAsync(factorSubject, password, "contract:seed", FactorChangeSessionEffect.Preserve);
    await scope
        .ServiceProvider.GetRequiredService<PasswordCredentialService>()
        .SetPasswordAsync(passkeySubject, password, "contract:seed", FactorChangeSessionEffect.Preserve);
    await scope
        .ServiceProvider.GetRequiredService<PasswordCredentialService>()
        .SetPasswordAsync(raiseSubject, password, "contract:seed", FactorChangeSessionEffect.Preserve);
    await scope
        .ServiceProvider.GetRequiredService<PasswordCredentialService>()
        .SetPasswordAsync(keepSubject, password, "contract:seed", FactorChangeSessionEffect.Preserve);
    await scope
        .ServiceProvider.GetRequiredService<PasswordCredentialService>()
        .SetPasswordAsync(rememberSubject, password, "contract:seed", FactorChangeSessionEffect.Preserve);
    await scope
        .ServiceProvider.GetRequiredService<PasswordCredentialService>()
        .SetPasswordAsync(inboxSubject, password, "contract:seed", FactorChangeSessionEffect.Preserve);
    await scope
        .ServiceProvider.GetRequiredService<PasswordCredentialService>()
        .SetPasswordAsync(streamSubject, password, "contract:seed", FactorChangeSessionEffect.Preserve);
    await scope
        .ServiceProvider.GetRequiredService<PasswordCredentialService>()
        .SetPasswordAsync(mailSubject, password, "contract:seed", FactorChangeSessionEffect.Preserve);
    await scope
        .ServiceProvider.GetRequiredService<PasswordCredentialService>()
        .SetPasswordAsync(filesSubject, password, "contract:seed", FactorChangeSessionEffect.Preserve);
    await scope
        .ServiceProvider.GetRequiredService<PasswordCredentialService>()
        .SetPasswordAsync(webSubject, password, "contract:seed", FactorChangeSessionEffect.Preserve);
#if TASSELLI_PRESENCE
    await scope
        .ServiceProvider.GetRequiredService<PasswordCredentialService>()
        .SetPasswordAsync(presenceASubject, password, "contract:seed", FactorChangeSessionEffect.Preserve);
    await scope
        .ServiceProvider.GetRequiredService<PasswordCredentialService>()
        .SetPasswordAsync(presenceBSubject, password, "contract:seed", FactorChangeSessionEffect.Preserve);
#endif
#if TASSELLI_NOTIFICATIONS
    await ContractNotifications.SeedAsync(scope.ServiceProvider, inboxSubject);
#endif
}
#if TASSELLI_EMAIL_CODES
ContractEmailCodes.RestrictAfterSeeding(app.Services);
#endif

// A private hop over plain HTTP, as the Kit's transport guide sets it up: the session routes again under two prefixes,
// before anything below claims HTTPS. One trusts the address the test connects from, the other only another one.
foreach ((string prefix, string proxy) in new[] { ("/contract/hop/trusted", "127.0.0.1"), ("/contract/hop/untrusted", "10.0.0.5") })
{
    app.Map(prefix, hop =>
    {
        hop.UseForwardedHeaders(ClientIpExtensions.CreateForwardedHeadersOptions(options =>
        {
            options.KnownProxies.Clear();
            options.KnownIPNetworks.Clear();
            options.KnownProxies.Add(System.Net.IPAddress.Parse(proxy));
            options.AllowedHosts.Add(new Uri(publicOrigin).Host);
        }));
        hop.UseRouting();
        hop.UseCors();
        hop.UseEndpoints(endpoints =>
        {
            endpoints.MapTasselliSessions();
            endpoints.MapGet("/address", (HttpContext http) => Results.Ok(new { scheme = http.Request.Scheme, host = http.Request.Host.Value }));
        });
    });
}

// The proxy in front of a real host terminates TLS; this host is its own proxy.
app.Use((http, next) =>
{
    http.Request.Scheme = "https";
    return next(http);
});
// Test control: the next state answer is rewritten as a host that breaks the 0.29 contract would write it (version 1,
// an upper-case subject, a null or malformed actor), so the Kit's refusal is checked on the real wire.
var stateRewrite = new ContractStateRewrite();
app.Use(async (http, next) =>
{
    string? mode = http.Request.Path == "/auth/identity/state" ? stateRewrite.Take() : null;
    if (mode is null)
    {
        await next(http);
        return;
    }
    Stream original = http.Response.Body;
    using var buffer = new MemoryStream();
    http.Response.Body = buffer;
    await next(http);
    http.Response.Body = original;
    byte[] bytes = buffer.ToArray();
    if (http.Response.StatusCode == StatusCodes.Status200OK && System.Text.Json.Nodes.JsonNode.Parse(bytes) is System.Text.Json.Nodes.JsonObject envelope && envelope["value"] is System.Text.Json.Nodes.JsonObject value)
    {
        switch (mode)
        {
            case "v1":
                value["version"] = 1;
                break;
            case "upper":
                value["userId"] = value["userId"]!.GetValue<string>().ToUpperInvariant();
                break;
            case "null-actor":
                value["actor"] = null;
                break;
            default:
                value["actor"] = new System.Text.Json.Nodes.JsonObject { ["userId"] = "not-a-guid" };
                break;
        }
        bytes = System.Text.Encoding.UTF8.GetBytes(envelope.ToJsonString());
    }
    http.Response.ContentLength = bytes.Length;
    await original.WriteAsync(bytes);
});
app.MapPost(
    "/contract/test/rewrite-next-state/{mode}",
    (string mode) =>
    {
        if (mode is not ("v1" or "upper" or "null-actor" or "malformed-actor"))
        {
            return Results.NotFound();
        }
        stateRewrite.Arm(mode);
        return Results.NoContent();
    }
);

// Only the BFF reaches the identity routes: it proves itself with the shared secret, which UseBffClientIp then
// removes. The test control routes are called by the test directly.
app.UseWhen(
    http => !http.Request.Path.StartsWithSegments("/contract/test"),
    branch =>
        branch.UseTasselliOidcBff(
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
app.UseTasselliHoneypots(options =>
{
    options.TrustedClientAddress = true;
    options.Paths = ["/.env", "/wp-admin*"];
});
#if TASSELLI_ACCESS
// The gate stands after the secret check above and the address middleware, which it reuses, and before routing.
app.UseTasselliAccessGate();
#endif
app.UseRouting();
app.UseCors();
app.UseAuthentication();
#if TASSELLI_RUNTIME_LOGIN
app.UseTasselliExternalLoginCallbacks();
#endif
app.UseAuthorization();
#if TASSELLI_ACTION_CONFIRMATION
app.UseTasselliActionConfirmation();
#endif
// One rate limiter in the pipeline for the inbox, presence, webhook and search routes alike.
#if TASSELLI_NOTIFICATIONS || TASSELLI_PRESENCE || TASSELLI_WEBHOOKS || TASSELLI_SEARCH || TASSELLI_WORKFLOWS
app.UseRateLimiter();
#endif
app.MapTasselliSessions();
app.MapTasselliIdentity();
app.MapTasselliLogin();
app.MapTasselliPasswordRoutes();
#if TASSELLI_REALTIME
ContractRealtime.Map(app, new Dictionary<string, AuthenticationSubject>(StringComparer.OrdinalIgnoreCase)
{
    [login] = subject,
    [ContractDefaults.ResetLogin] = resetSubject,
    [ContractDefaults.TabsLogin] = tabsSubject,
    [ContractDefaults.StreamLogin] = streamSubject,
});
#endif
#if TASSELLI_EMAIL_CODES
ContractEmailCodes.Map(app, subject);
#endif
#if TASSELLI_PRESENCE
ContractPresence.Map(app);
#endif
#if TASSELLI_WEBHOOKS
ContractWebhooks.Map(app);
#endif
#if TASSELLI_SEARCH
ContractSearch.Map(app);
#endif
#if TASSELLI_WORKFLOWS
ContractWorkflows.Map(app);
#endif
#if TASSELLI_NOTIFICATIONS
ContractNotifications.Map(app);
ContractNotifications.MapStream(app, new Dictionary<string, AuthenticationSubject>(StringComparer.OrdinalIgnoreCase)
{
    [ContractDefaults.StreamLogin] = streamSubject,
});
ContractNotifications.MapUnsubscribe(app, new Dictionary<string, AuthenticationSubject>(StringComparer.OrdinalIgnoreCase)
{
    [ContractDefaults.MailLogin] = mailSubject,
    [ContractDefaults.InboxLogin] = inboxSubject,
});
#endif

// Test control: moves this host's clock forward, so an access token lapses or a sign-in grows old without waiting.
app.MapPost(
    "/contract/test/clock",
#if TASSELLI_ACCESS
    async (ClockShift shift, ShiftedClock shifted, IServiceProvider services) =>
    {
        shifted.Advance(TimeSpan.FromSeconds(shift.AdvanceSeconds));
        // The block list is stamped with this clock and goes stale after five minutes of it, while its refresh timer
        // runs in real time: read it again at once, so a shift never leaves the policy unreadable.
        await ContractAccess.RefreshAsync(services, shifted);
        return Results.Ok(new { now = shifted.GetUtcNow() });
    }
#else
    (ClockShift shift, ShiftedClock shifted) =>
    {
        shifted.Advance(TimeSpan.FromSeconds(shift.AdvanceSeconds));
        return Results.Ok(new { now = shifted.GetUtcNow() });
    }
#endif
);

// Test control: the honeypot signals the host recorded, with their source partition.
app.MapGet(
    "/contract/test/honeypot-signals",
    () => Results.Ok(honeypotSignals.Snapshot().Select(signal => new { rule = signal.Rule, source = signal.SourcePartition, detail = signal.Detail }))
);

// Test control: the person signs in at the stub provider, which answers the code for the authorization request.
app.MapPost("/contract/test/idp/authorize", (IdpSignIn signIn) => Results.Ok(new { code = idp.Authorize(new Uri(signIn.Url)) }));

// Test control: a sign-up for an address the product has not confirmed yet. The product issues a confirmation link
// that lives `lifetimeSeconds` and "mails" it to the synthetic outbox; the answer carries no token.
app.MapPost(
    "/contract/test/sign-ups",
    async (SignUp signUp, OneTimeIntentService intents) =>
    {
        Guid userId = Guid.NewGuid();
        long emailVersion = signUps.Add(userId, signUp.Email);
        IssuedOneTimeIntent issued = await intents.IssueAsync(
            ContractSignUps.Purpose,
            new AuthenticationSubject(ContractDefaults.Authority, userId),
            emailVersion,
            TimeSpan.FromSeconds(signUp.LifetimeSeconds)
        );
        signUps.Mail(signUp.Email, issued.Token);
        return Results.Ok(new { userId });
    }
);

// Test control: the product mails a new confirmation link for an existing sign-up (a resend); older links stay valid.
app.MapPost(
    "/contract/test/sign-ups/{userId:guid}/resend",
    async (Guid userId, OneTimeIntentService intents) =>
    {
        IssuedOneTimeIntent issued = await intents.IssueAsync(
            ContractSignUps.Purpose,
            new AuthenticationSubject(ContractDefaults.Authority, userId),
            signUps.EmailVersion(userId),
            TimeSpan.FromMinutes(10)
        );
        signUps.Mail(signUps.Email(userId), issued.Token);
        return Results.NoContent();
    }
);

// Test control: the product slot of the authentication state names another person's profile until switched back.
app.MapPost(
    "/contract/test/profile-mismatch/{on:bool}",
    (bool on, ContractProfiles profiles) =>
    {
        profiles.Mismatch = on;
        return Results.NoContent();
    }
);

// Test control: the next password write is refused by the product's write participant, once.
app.MapPost("/contract/test/refuse-next-password-write", () =>
{
    writeRefusal.Arm();
    return Results.NoContent();
});

// Test control: the synthetic outbox (the last mail to an address) and how often an account was confirmed.
app.MapGet("/contract/test/outbox", (string to) => signUps.LastMail(to) is { } text ? Results.Ok(new { text }) : Results.NotFound());
app.MapGet(
    "/contract/test/sign-ups/{userId:guid}",
    (Guid userId) => Results.Ok(new { confirmations = signUps.Confirmations(userId), passwords = signUps.Passwords(userId) })
);

// The product's confirmation route, called by the BFF when the person presses the button on the link's page. Every
// failure of the token answers the same InvalidProof, as the Kit's refusal does.
app.MapPost(
    "/contract/sign-ups/confirm",
    async (EmailConfirmation confirmation, OneTimeIntentService intents) =>
    {
        OneTimeIntentRedemption result;
        try
        {
            result = await intents.ConsumeAsync(
                confirmation.Token ?? "",
                ContractSignUps.Purpose,
                (subject, _) => ValueTask.FromResult(signUps.EmailVersion(subject.UserId))
            );
        }
        catch (FormatException)
        {
            // Tasselli 0.29 throws for a token whose unused base64url bits are set: the same refusal as any other.
            return Results.Json(Envelope.Failure("Authentication.InvalidProof"), statusCode: StatusCodes.Status400BadRequest);
        }
        if (result.Status != OneTimeIntentStatus.Redeemed || result.Intent is not { } intent)
        {
            return Results.Json(Envelope.Failure("Authentication.InvalidProof"), statusCode: StatusCodes.Status400BadRequest);
        }
        signUps.Confirm(intent.Subject.UserId);
        await intents.FinishAsync(intent.Id);
        // The address is confirmed: links mailed before this one (resends) are void.
        await intents.RevokeForSubjectAsync(intent.Subject, ContractSignUps.Purpose);
        return Results.Ok(Envelope.Of(new { }));
    }
);

// A registration finished with a password, on a wire that answers 204: the password rule is checked before the link
// is spent, so a refused password keeps the link usable.
app.MapPost(
    "/contract/sign-ups/complete",
    async (RegistrationCompletion completion, OneTimeIntentService intents) =>
    {
        if (completion.Password is not { Length: >= 12 })
        {
            return Results.Json(Envelope.Failure("Authentication.PasswordPolicy"), statusCode: StatusCodes.Status422UnprocessableEntity);
        }
        OneTimeIntentRedemption result;
        try
        {
            result = await intents.ConsumeAsync(
                completion.Token ?? "",
                ContractSignUps.Purpose,
                (subject, _) => ValueTask.FromResult(signUps.EmailVersion(subject.UserId))
            );
        }
        catch (FormatException)
        {
            return Results.Json(Envelope.Failure("Authentication.InvalidProof"), statusCode: StatusCodes.Status400BadRequest);
        }
        if (result.Status != OneTimeIntentStatus.Redeemed || result.Intent is not { } intent)
        {
            return Results.Json(Envelope.Failure("Authentication.InvalidProof"), statusCode: StatusCodes.Status400BadRequest);
        }
        signUps.Confirm(intent.Subject.UserId);
        signUps.SetPassword(intent.Subject.UserId);
        await intents.FinishAsync(intent.Id);
        await intents.RevokeForSubjectAsync(intent.Subject, ContractSignUps.Purpose);
        return Results.NoContent();
    }
);

// The product's OIDC begin routes, called by the BFF with the session's CSRF token: the Google-, Microsoft- and
// Apple-profile stubs, all answered by the synthetic identity provider.
app.MapPost("/contract/oidc/begin", (HttpContext http, OidcLoginBridge bridge) => BeginAsync(http, bridge, provider));
app.MapPost("/contract/oidc/microsoft/begin", (HttpContext http, OidcLoginBridge bridge) => BeginAsync(http, bridge, microsoftProvider));
app.MapPost("/contract/oidc/apple/begin", (HttpContext http, OidcLoginBridge bridge) => BeginAsync(http, bridge, appleProvider));
// Signed-in purposes, finished by the product's completion and reauthentication authority during the callback. The
// stand-in binds the reauthentication to the main person, whom the test signs in through the provider.
app.MapPost(
        "/contract/oidc/link/begin",
        (HttpContext http, OidcLoginBridge bridge) =>
            bridge.BeginAsync(http, provider, new OidcLoginContext("contract-link", OidcLoginPurpose.Link, "/settings/security"))
    )
    .RequireAuthorization();
app.MapPost(
        "/contract/oidc/reauth/begin",
        (HttpContext http, OidcLoginBridge bridge) =>
            bridge.BeginAsync(
                http,
                provider,
                new OidcLoginContext("contract-reauth", OidcLoginPurpose.Reauthenticate, "/settings/security")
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
app.MapPost(
    "/contract/test/refuse-next-oidc",
    (ContractOidcRecords records) =>
    {
        records.RefuseNext();
        return Results.NoContent();
    }
);
ContractNativeLogin.Map(app, provider, idp);
ContractBridgeRoutes.Map(app, bridgeFlows, [provider, microsoftProvider]);
#if TASSELLI_RUNTIME_LOGIN
ContractRuntimeLogin.Map(app, subject);
#endif
ContractPasskeyLogin.Map(app);
ContractFiles.Map(app);
// Test control: the next sign-in at the stub provider names an external person no account is linked to.
app.MapPost("/contract/test/idp/next-unlinked", () =>
{
    idp.NextSubject("external-person-unlinked");
    return Results.NoContent();
});
#if TASSELLI_PROVIDER_REAUTH
// Test control: the next sign-in at the stub provider names the provider-only person.
app.MapPost("/contract/test/idp/next-provider-only", () =>
{
    idp.NextSubject(ContractDefaults.ProviderOnlyExternalSubject);
    return Results.NoContent();
});
#endif
app.MapGet("/contract/test/oidc-records", (ContractOidcRecords records) => Results.Ok(new { links = records.Links, reauthentications = records.Reauthentications }));

static async Task BeginAsync(HttpContext http, OidcLoginBridge bridge, OidcProvider provider)
{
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
        await bridge.BeginAsync(http, provider, context);
    }
}

// A product read, and product writes behind a step-up younger than two minutes: one also takes the session's
// elevation window, the other only a proof.
app.MapGet("/contract/orders", () => Results.Ok(Envelope.Of(new { orders = Array.Empty<object>() })))
    .RequireAuthorization();
int approvals = 0;
app.MapGet("/contract/test/elevation-effects", async (ContractContext db) => Results.Ok(new
{
    consumptions = await db.Set<AuthenticationAuditRecord>().CountAsync(row => row.EventCode == "Authentication.SessionElevated"),
    approvals = Volatile.Read(ref approvals),
}));
app.MapPost("/contract/orders/approve", () =>
    {
        Interlocked.Increment(ref approvals);
        return Results.Ok(Envelope.Of(new { approved = true }));
    })
    .RequireAuthorization()
    .RequireTasselliAssurance(AuthenticationAssurance.Primary, TimeSpan.FromMinutes(2), allowElevation: true);
app.MapPost("/contract/orders/cancel", () => Results.Ok(Envelope.Of(new { cancelled = true })))
    .RequireAuthorization()
    .RequireTasselliAssurance(AuthenticationAssurance.Primary, TimeSpan.FromMinutes(2), allowElevation: false);

// A product stand-in, not Tasselli behaviour: a write that honours Idempotency-Key (a repeated key answers the first
// outcome without running again) and one that does not; both count executions, and the next answer can be dropped.
var notes = new ContractNotes();
app.MapPost("/contract/test/drop-next-note", () =>
{
    notes.DropNext();
    return Results.NoContent();
});
app.MapGet("/contract/test/notes", () => Results.Ok(new { executions = notes.Executions }));
app.MapPost(
        "/contract/notes",
        (HttpContext http) => notes.Write(http, http.Request.Headers["Idempotency-Key"].ToString())
    )
    .RequireAuthorization();
app.MapPost("/contract/notes/plain", (HttpContext http) => notes.Write(http, null)).RequireAuthorization();

// A product form whose input the backend refuses: one error, or several in a ValidationError. The texts repeat what was typed.
app.MapPost("/contract/customers/{form}", (CustomerInput input) =>
    {
        var name = new FieldValidationError("Customer.NameTooLong", $"'{input.Name}' is too long.", "name", 40);
        Error error = input.Single ? name : new ValidationError([
            name,
            new FieldValidationError("Customer.PostalCodeRequired", $"'{input.Name}' has no postal code.", "lines[0].postalCode"),
            Error.Validation("Customer.Incomplete", $"'{input.Name}' is not complete."),
        ]);
        return Result.Failure(error).ToApiResult();
    })
    .RequireAuthorization();

#if TASSELLI_ACTION_CONFIRMATION
ContractActionConfirmation.Map(app);
#endif

app.Run();

internal static class ContractDefaults
{
    public const string Authority = "contract";
    public const string ApplicationId = "contract";
    public static readonly Guid UserId = Guid.Parse("0b7e6f2a-3c41-4d5e-9f60-1a2b3c4d5e6f");
    public const string ResetLogin = "reset@contract.test";
    public static readonly Guid ResetUserId = Guid.Parse("5d1c9a3e-7b2f-4e60-8a41-2c3d4e5f6a7b");

    // A third person for the session-scoped cancel, so its sign-ins leave the other two their attempt limits.
    public const string TabsLogin = "tabs@contract.test";
    public static readonly Guid TabsUserId = Guid.Parse("9a6b2c1d-4e3f-4a50-8b61-7c8d9e0f1a2b");

    // A fourth person, who enrolls an authenticator app and then signs in with a second factor.
    public const string FactorLogin = "factor@contract.test";
    public static readonly Guid FactorUserId = Guid.Parse("3e8f1a2b-6c7d-4e9f-8a0b-1c2d3e4f5a6b");

    // A fifth person, who enrolls passkeys and signs in with them.
    public const string PasskeyLogin = "passkey@contract.test";
    public static readonly Guid PasskeyUserId = Guid.Parse("7c2d9e4f-1a3b-4c5d-8e6f-0a1b2c3d4e5f");

    // Two people who each enroll an authenticator app: one under a password proof (raised from Tasselli 0.32), one
    // with no proof at all.
    public const string RaiseLogin = "raise@contract.test";
    public static readonly Guid RaiseUserId = Guid.Parse("4b6e8d1c-2f3a-4a5b-9c7d-6e8f0a1b2c3d");
    public const string KeepLogin = "keep@contract.test";
    public static readonly Guid KeepUserId = Guid.Parse("8d1f3a5c-7e9b-4c2d-a4f6-1b3d5e7f9a0c");

    // A person whose inbox holds the seeded notifications (Tasselli 0.32 and later), read and changed only by the
    // notification cases.
    public const string InboxLogin = "inbox@contract.test";
    public static readonly Guid InboxUserId = Guid.Parse("2c4e6a8b-1d3f-4b5c-9e7a-0b2d4f6a8c1e");

    // A person of the notification stream cases only (Tasselli 0.32 and later): the hub watches its inbox, and its
    // sessions are invalidated there, so the other cases keep theirs.
    public const string StreamLogin = "stream@contract.test";
    public static readonly Guid StreamUserId = Guid.Parse("6e1a3c5b-8d2f-4e7a-b9c1-3d5f7a9b1c2e");

    // A person of the one-click unsubscribe cases only (Tasselli 0.32 and later): mail is sent to it and its mail
    // setting is switched off from the mail's link, so the other cases keep theirs.
    public const string MailLogin = "mail@contract.test";
    public static readonly Guid MailUserId = Guid.Parse("9f2b4d6e-3a5c-4e7b-8d1f-5b7d9e1a3c4f");

    // A person of the remembered factor cases only (Tasselli 0.34 with RememberedFactor): it enrolls an authenticator app,
    // and the grants it earns belong to it, so the other cases keep their sign-ins.
    public const string RememberLogin = "remember@contract.test";
    public static readonly Guid RememberUserId = Guid.Parse("5a7c9e1b-3d5f-4a6c-8e0a-2c4e6a8c0e1a");

    // A person of the file with a step-up only: it enrolls an authenticator app, so the other cases keep their sign-ins.
    public const string FilesLogin = "files@contract.test";
    public static readonly Guid FilesUserId = Guid.Parse("4d6f8b0a-2c3e-4f5a-9b7c-1e3a5c7d9f0b");

    // A person of the web handler cases only: it enrolls an authenticator app, so the other cases keep their sign-ins.
    public const string WebLogin = "web@contract.test";
    public static readonly Guid WebUserId = Guid.Parse("8c0e2a4f-6b7d-4c9e-a1f3-5d7b9e1c3a6f");

    // Two people of the presence cases only (Tasselli 0.35 and later): they see each other on a resource, and their
    // sessions come and go with the cases.
    public const string PresenceALogin = "presence-a@contract.test";
    public static readonly Guid PresenceAUserId = Guid.Parse("3b5d7f9a-1c2e-4d6f-8a0b-4c6e8a0b2d4f");
    public const string PresenceBLogin = "presence-b@contract.test";
    public static readonly Guid PresenceBUserId = Guid.Parse("7e9a1c3b-5d6f-4a8c-b0d2-6f8a0c2e4b6d");

    // A person who signs in only through the stub provider, with no password (Tasselli 0.33 provider reauthentication).
    public const string ProviderOnlyExternalSubject = "external-person-provider-only";
    public static readonly Guid ProviderOnlyUserId = Guid.Parse("1d3f5b7a-9c2e-4a6b-8f1d-7a9c2e4b6d8f");
}

internal sealed record CustomerInput(string Name, bool Single);

internal sealed record ClockShift(int AdvanceSeconds);

internal sealed record IdpSignIn(string Url);

internal sealed record SignUp(string Email, int LifetimeSeconds);

internal sealed record EmailConfirmation(string? Token);

internal sealed record RegistrationCompletion(string? Token, string? Password);

// Reset mail for the second person, into the same synthetic outbox.
internal sealed class ContractResetMailer(ContractSignUps outbox, string login, AuthenticationSubject subject) : IPasswordResetMailer
{
    public Task SendAsync(PasswordResetLink link, CancellationToken cancellationToken)
    {
        if (link.Subject == subject) outbox.MailReset(login, link.Token);
        return Task.CompletedTask;
    }
}

// Email login links for the same person, into the same synthetic outbox.
internal sealed class ContractLoginLinkMailer(ContractSignUps outbox, string login, AuthenticationSubject subject) : IEmailLinkLoginMailer
{
    public Task SendAsync(EmailLoginLink link, CancellationToken cancellationToken)
    {
        if (link.Subject == subject) outbox.MailLoginLink(login, link.Token);
        return Task.CompletedTask;
    }
}

internal sealed class ContractStateRewrite
{
    private string? _mode;

    public void Arm(string mode) => Interlocked.Exchange(ref _mode, mode);

    public string? Take() => Interlocked.Exchange(ref _mode, null);
}

internal sealed class ContractWriteRefusal
{
    private int _armed;

    public void Arm() => Interlocked.Exchange(ref _armed, 1);

    public bool Take() => Interlocked.Exchange(ref _armed, 0) == 1;
}

// A product row written with the password, as a participant does; armed, it refuses the write once.
internal sealed class ContractRefusingParticipant(ContractWriteRefusal refusal) : IPasswordWriteParticipant<ContractContext>
{
    public Task OnWritingAsync(ContractContext context, PasswordWriteNotice write, CancellationToken cancellationToken) =>
        refusal.Take() ? throw new InvalidOperationException("The product refused the password write.") : Task.CompletedTask;
}

// The product's own sign-up records: an address, its version (a change of address would bump it and so void the links
// already mailed) and how often it was confirmed. The outbox stands in for the mail transport.
internal sealed class ContractSignUps(string publicOrigin)
{
    public const string Purpose = "contract.sign-up-confirmation";
    private readonly Lock _gate = new();
    private readonly Dictionary<Guid, (string Email, long Version, int Confirmations, int Passwords)> _accounts = [];
    private readonly Dictionary<string, string> _outbox = new(StringComparer.OrdinalIgnoreCase);

    public long Add(Guid userId, string email)
    {
        lock (_gate)
        {
            _accounts[userId] = (email, 1, 0, 0);
            return 1;
        }
    }

    public long EmailVersion(Guid userId)
    {
        lock (_gate)
        {
            // An unknown account can never match: versions start at 1.
            return _accounts.TryGetValue(userId, out var account) ? account.Version : -1;
        }
    }

    public void Confirm(Guid userId)
    {
        lock (_gate)
        {
            var account = _accounts[userId];
            _accounts[userId] = account with { Confirmations = account.Confirmations + 1 };
        }
    }

    public string Email(Guid userId)
    {
        lock (_gate)
        {
            return _accounts[userId].Email;
        }
    }

    public void SetPassword(Guid userId)
    {
        lock (_gate)
        {
            var account = _accounts[userId];
            _accounts[userId] = account with { Passwords = account.Passwords + 1 };
        }
    }

    public int Passwords(Guid userId)
    {
        lock (_gate)
        {
            return _accounts.TryGetValue(userId, out var account) ? account.Passwords : 0;
        }
    }

    public int Confirmations(Guid userId)
    {
        lock (_gate)
        {
            return _accounts.TryGetValue(userId, out var account) ? account.Confirmations : 0;
        }
    }

    public void Mail(string to, string token)
    {
        lock (_gate)
        {
            _outbox[to] = $"Confirm your address: {publicOrigin}/confirm-email#token={token}";
        }
    }

    public void MailLoginLink(string to, string token)
    {
        lock (_gate)
        {
            _outbox[to] = $"Sign in: {publicOrigin}/login/link#token={token}";
        }
    }

    public void MailCode(string to, string code)
    {
        lock (_gate)
        {
            _outbox[to] = $"Your registration code: {code}";
        }
    }

    public void MailReset(string to, string token)
    {
        lock (_gate)
        {
            _outbox[to] = $"Choose a new password: {publicOrigin}/reset-password#token={token}";
        }
    }

    public string? LastMail(string to)
    {
        lock (_gate)
        {
            return _outbox.GetValueOrDefault(to);
        }
    }
}

internal static class Envelope
{
    public static object Of(object value) => new { isSuccess = true, value, error = (object?)null };

    public static object Failure(string code) =>
        new { isSuccess = false, value = (object?)null, error = new { code, description = "", type = 0 } };
}

internal sealed class ShiftedClock : TimeProvider
{
    private long _offsetTicks;

    public void Advance(TimeSpan by) => Interlocked.Add(ref _offsetTicks, by.Ticks);

    public override DateTimeOffset GetUtcNow() =>
        System.GetUtcNow().AddTicks(Interlocked.Read(ref _offsetTicks));
}

internal sealed class ContractAccounts(IReadOnlyDictionary<string, AuthenticationSubject> logins)
    : IAuthenticationAccountResolver
{
    public Task<AuthenticationSubject?> FindByLoginAsync(string value, CancellationToken cancellationToken) =>
        Task.FromResult(logins.TryGetValue(value, out AuthenticationSubject? found) ? found : null);
}

// The product's profile of a subject, carried in the product slot of the authentication state.
internal sealed class ContractProfiles
{
    public volatile bool Mismatch;

    public System.Text.Json.JsonElement Of(AuthenticationSubject subject) =>
        System.Text.Json.JsonSerializer.SerializeToElement(
            new { profileId = Mismatch ? Guid.Empty : subject.UserId, locale = "en" }
        );
}

internal sealed class ContractFacts(ContractProfiles profiles) : IAuthenticationFactsSource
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
    ) =>
        Task.FromResult<AuthenticationFacts?>(
            new(new AuthenticationPrincipalFacts(subject, [])) { Product = profiles.Of(subject) }
        );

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
        modelBuilder.ApplyConfiguration(new OneTimeIntentConfiguration());
#if TASSELLI_NOTIFICATIONS
        modelBuilder.ApplyTasselliNotifications();
#if TASSELLI_NOTIFICATION_PUSH
        modelBuilder.ApplyTasselliNotificationPush();
#endif
#endif
#if TASSELLI_WEBHOOKS
        modelBuilder.ApplyTasselliWebhooks();
#endif
#if TASSELLI_WORKFLOWS
        ContractWorkflows.Model(modelBuilder);
#endif
#if TASSELLI_REMEMBERED_FACTOR
        modelBuilder.ApplyConfiguration(new RememberedFactorConfiguration());
#endif
#if TASSELLI_ACCESS
        modelBuilder.ApplyConfiguration(new NetworkZoneConfiguration());
        modelBuilder.ApplyConfiguration(new AccessRuleConfiguration());
        modelBuilder.ApplyConfiguration(new AuthenticationAuditAccessConfiguration());
#endif
#if TASSELLI_ACTION_CONFIRMATION
        modelBuilder.ApplyConfiguration(new ActionConfirmationConfiguration());
        modelBuilder.ApplyConfiguration(new AuthenticationAuditActionConfiguration());
#endif
    }
}

internal sealed class ContractNotes
{
    private readonly object gate = new();
    private readonly Dictionary<string, string> answered = new();
    private bool dropNext;

    public int Executions { get; private set; }

    public void DropNext()
    {
        lock (gate)
        {
            dropNext = true;
        }
    }

    public IResult Write(HttpContext http, string? key)
    {
        string id;
        bool drop;
        lock (gate)
        {
            if (!string.IsNullOrEmpty(key) && answered.TryGetValue(key, out var first))
            {
                id = first;
            }
            else
            {
                Executions++;
                id = $"note-{Executions}";
                if (!string.IsNullOrEmpty(key))
                {
                    answered[key] = id;
                }
            }
            drop = dropNext;
            dropNext = false;
        }
        if (drop)
        {
            // The write happened; its answer never reaches the caller.
            http.Abort();
            return Results.Empty;
        }
        return Results.Ok(Envelope.Of(new { id }));
    }
}

internal sealed class RecordedSignals : ISecuritySignalWriter
{
    private readonly Lock _gate = new();
    private readonly List<SecuritySignal> _signals = [];

    public bool TryWrite(SecuritySignal signal)
    {
        lock (_gate)
        {
            _signals.Add(signal);
        }
        return true;
    }

    public SecuritySignal[] Snapshot()
    {
        lock (_gate)
        {
            return [.. _signals];
        }
    }
}
