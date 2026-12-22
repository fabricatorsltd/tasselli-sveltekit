// Outbound webhook management of the contract cases (Tasselli 0.37 and later): MapTasselliWebhooks behind the BFF
// secret, as a product maps it, over the webhook store of the host's SQLite database. Every signed-in person may manage
// two scopes; a third answers 404. The endpoint of every subscription is a private address that the host's destination
// callback admits while the "network" switch is on (off by default; a case turns it on around the write that needs it): with it off, every send is refused at connect (class Unreachable), so
// no case ever leaves the machine. Test controls publish an event and flip the switch. The URL, the retry and the age
// limits are short, and the host clock moves (the clock control), so a delivery can run out of its age. The same routes
// are mapped a second time under /webhooks-stepped with a step-up on their Changes group, as a host that steps up the
// writes that can send data to a new place: a proof younger than two minutes, in the step-up header only. With action
// confirmation (0.34 and later) they are mapped a third time under /webhooks-confirmed with RFC 0001 confirmation on each
// route of Changes, its own action name and the policy of the Tasselli guide: the scope and the body as sent are bound to
// the ticket, the target is resolved as the routes check it, and the verification asks for a primary authentication younger
// than two minutes. The webhook control run (0.38 and later, CONTRACT_WEBHOOK_CONTROL) turns on RFC 0015's delivery control:
// endpoints are verified, a gate disables on demand, a 404 is final and one more type collapses. Its only endpoint is the
// test's own server, on the address of this machine that the variable names, over http and on any port.
using System.Security.Claims;
using System.Text.Json;
using System.Threading.RateLimiting;
using Microsoft.AspNetCore.DataProtection;
using Microsoft.Extensions.DependencyInjection.Extensions;
using Tasselli.Application.Security.Secrets;
using Tasselli.Application.Security.StrongAuthentication;
#if TASSELLI_ACTION_CONFIRMATION
using Tasselli.Authentication.ActionConfirmation;
#endif
using Tasselli.Authentication.AspNetCore;
using Tasselli.Security.DataProtection;
using Tasselli.Tenancy;
using Tasselli.Webhooks;
using Tasselli.Webhooks.AspNetCore;
using Tasselli.Webhooks.EntityFrameworkCore;

internal static class ContractWebhooks
{
    public const string Policy = "contract-webhooks";
    public const string RateLimit = "contract-webhooks-limit";
    public const string Scope = "contract:hooks";
    public const string OtherScope = "contract/hooks-other";
    public const string PaidType = "contract.invoice.paid";
    public const string VoidedType = "contract.invoice.voided";
    public const string Endpoint = "10.0.0.5";

    private static volatile bool network;

#if TASSELLI_WEBHOOK_CONTROL
    public const string FeedType = "contract.feed.changed";

    private static readonly string? receiver = Environment.GetEnvironmentVariable("CONTRACT_WEBHOOK_CONTROL");

    public static volatile bool GateDisables;
#endif

    public static void AddServices(IServiceCollection services)
    {
        services.AddAuthorizationBuilder().AddPolicy(Policy, policy => policy.RequireAuthenticatedUser());
        services.AddRateLimiter(options =>
        {
            options.RejectionStatusCode = StatusCodes.Status429TooManyRequests;
            options.AddPolicy(RateLimit, _ => RateLimitPartition.GetNoLimiter("webhooks"));
        });
        var protector = new DataProtectionSecretProtector(new EphemeralDataProtectionProvider());
        services.TryAddSingleton<ISecretProtector>(protector);
        services.TryAddSingleton<IBinarySecretProtector>(protector);
        services.AddTasselliSingleTenantDatabase<ContractContext>();
        services.AddSingleton<IWebhookAccess, ContractWebhookAccess>();
        services.AddTasselliWebhooks(
            types =>
            {
                types
                    .Type(PaidType, type => type.Describe("An invoice was paid.").Example(Json("""{"invoiceId":"inv_1","amount":120}""")))
                    .Type(VoidedType, type => type.Describe("An invoice was voided."));
#if TASSELLI_WEBHOOK_CONTROL
                if (receiver is not null)
                {
                    types.Type(FeedType, type => type.Describe("The feed changed.").CollapsePending());
                }
#endif
            },
            options =>
            {
                options.AllowPrivateNetwork = true;
                options.AllowedDestinations = (destination, _) =>
                    ValueTask.FromResult(network && destination.Url.Host == Endpoint);
                options.Timeout = TimeSpan.FromSeconds(1);
                options.MaximumAge = TimeSpan.FromHours(1);
                options.FirstBackoff = TimeSpan.FromSeconds(1);
                options.MaximumBackoff = TimeSpan.FromSeconds(1);
#if TASSELLI_WEBHOOK_CONTROL
                if (receiver is not null)
                {
                    options.VerifyEndpoints = true;
                    options.DisableOnStatus = status => status == 404;
                    options.AllowedDestinations = (destination, _) =>
                        ValueTask.FromResult(destination.Url.Host == receiver);
                    options.RequireHttps = false;
                    options.AllowedPorts = [];
                    // One request at a time, held by the test for as long as it needs the others to wait.
                    options.PerSubscriptionInFlight = 1;
                    options.Timeout = TimeSpan.FromSeconds(30);
                }
#endif
            }
        );
#if TASSELLI_WEBHOOK_CONTROL
        if (receiver is not null)
        {
            services.AddSingleton<IWebhookDeliveryGate, ContractWebhookGate>();
        }
#endif
        services.AddTasselliWebhookStore<ContractContext>(options =>
        {
            options.PollInterval = TimeSpan.FromMilliseconds(100);
            options.IdleInterval = TimeSpan.FromMilliseconds(500);
        });
    }

    public static void Map(WebApplication app)
    {
        app.MapTasselliWebhooks("/webhooks", Policy, RateLimit);
        app.MapTasselliWebhooks("/webhooks-stepped", Policy, RateLimit)
            .Changes.RequireTasselliAssurance(AuthenticationAssurance.Primary, TimeSpan.FromMinutes(2), allowElevation: false);
#if TASSELLI_ACTION_CONFIRMATION
        WebhookRoutes confirmed = app.MapTasselliWebhooks("/webhooks-confirmed", Policy, RateLimit);
        confirmed.Create.RequireTasselliActionConfirmation("webhooks.create", ConfirmWebhookChange);
        confirmed.Update.RequireTasselliActionConfirmation("webhooks.update", ConfirmWebhookChange);
        confirmed.RotateSecret.RequireTasselliActionConfirmation("webhooks.rotate-secret", ConfirmWebhookChange);
        confirmed.RecoverAcrossUrlChange.RequireTasselliActionConfirmation("webhooks.recover-across-url-change", ConfirmWebhookChange);
#endif
        // Test controls: an event of a scope, and the switch that lets the host's callback admit the endpoint.
        app.MapPost(
            "/contract/test/webhooks/publish",
            async (string scope, string type, string key, IWebhookPublisher publisher) =>
            {
                WebhookPublishResult published = await publisher.PublishAndSaveAsync(
                    new WebhookEvent(scope, type, Json("""{"invoiceId":"inv_1","amount":120}"""), key)
                );
                return Results.Ok(new { messageId = published.MessageId, duplicate = published.Duplicate });
            }
        );
        app.MapPost(
            "/contract/test/webhooks/network",
            (bool admit) =>
            {
                network = admit;
                return Results.NoContent();
            }
        );
#if TASSELLI_WEBHOOK_CONTROL
        app.MapPost(
            "/contract/test/webhooks/gate",
            (bool disable) =>
            {
                GateDisables = disable;
                return Results.NoContent();
            }
        );
#endif
    }

#if TASSELLI_ACTION_CONFIRMATION
    private static void ConfirmWebhookChange(ActionConfirmationPolicy action)
    {
        action.Assurance = new AssuranceRequirement(AuthenticationAssurance.Primary, TimeSpan.FromMinutes(2));
        action.Describe = context =>
        {
            WebhookWriteInput input = context.Argument<WebhookWriteInput>(0);
            return new ActionRequest(
                [new("webhook", input.SubscriptionId?.ToString() ?? "new")],
                ActionPayload.Create().Add("scope", input.Scope).Add("body", input.Body)
            );
        };
        action.Resolve = async (context, request, cancellationToken) =>
            await context.Argument<WebhookWriteInput>(0).ResolveAsync(context.User, cancellationToken) is { } target
                ? new ActionState([new(target.Version, target.DisplayName)])
                : null;
    }
#endif

    private static JsonElement Json(string text) => JsonDocument.Parse(text).RootElement.Clone();
}

internal sealed class ContractWebhookAccess : IWebhookAccess
{
    public ValueTask<bool> CanManageAsync(
        ClaimsPrincipal caller,
        string scope,
        CancellationToken cancellationToken
    ) =>
        ValueTask.FromResult(
            caller.Identity?.IsAuthenticated == true
            && (scope == ContractWebhooks.Scope || scope == ContractWebhooks.OtherScope)
        );
}

#if TASSELLI_WEBHOOK_CONTROL
internal sealed class ContractWebhookGate : IWebhookDeliveryGate
{
    public ValueTask<WebhookGateDecision> CheckAsync(
        WebhookDeliveryCheck check,
        CancellationToken cancellationToken
    ) =>
        ValueTask.FromResult(
            ContractWebhooks.GateDisables ? WebhookGateDecision.Disable : WebhookGateDecision.Send
        );
}
#endif
