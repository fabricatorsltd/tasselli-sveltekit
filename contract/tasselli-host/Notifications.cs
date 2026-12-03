// The notification inbox of the contract cases (Tasselli 0.32 and later): MapTasselliNotifications behind the BFF
// secret, as a product maps it, with a product access port that lets every signed-in person read two scopes, one
// product type, one mandatory type and an in-memory catalog. One person of its own gets the seeded notifications, so
// the other cases never see them. A third scope has no reader and answers 404.
using System.Security.Claims;
using System.Text.Json;
using System.Threading.RateLimiting;
using Tasselli.Application.Localization;
using Tasselli.Application.Notifications;
using Tasselli.Application.Security.StrongAuthentication;
using Tasselli.Authentication.AspNetCore;
using Tasselli.Infrastructure.Notifications;
using Tasselli.Kernel.Security;
using Tasselli.Notifications.AspNetCore;

internal static class ContractNotifications
{
    public const string Policy = "contract-notifications";
    public const string RateLimit = "contract-inbox";
    public const string App = "contract";
    public const string Scope = "contract:inbox";
    public const string OtherScope = "contract/other";
    public const string NoticeType = "contract.inbox.notice";
    public const string MandatoryType = "contract.inbox.security";
    public const string AllowedOrigin = "https://help.contract.test";
    public const int Seeded = 25;

    public static void AddServices(IServiceCollection services)
    {
        services.AddAuthorizationBuilder().AddPolicy(Policy, policy => policy.RequireAuthenticatedUser());
        services.AddRateLimiter(options => options.AddPolicy(RateLimit, _ => RateLimitPartition.GetNoLimiter("inbox")));
        services.AddSingleton<ITranslationCatalogSource, ContractCatalog>();
        services.AddSingleton<IInboxAccess, ContractInboxAccess>();
        services.AddTasselliNotificationTypes(types =>
            types
                .Add(NoticeType, type =>
                    type.Catalog(App, "notice.title", "notice.text")
                        .Category("contract")
                        .Allow(InboxChannel.InApp, InboxChannel.Mail)
                        .Sample(Json("""{"n":1}"""))
                )
                .Add(MandatoryType, type =>
                    type.Catalog(App, "security.title", "security.text")
                        .Allow(InboxChannel.InApp)
                        .Mandatory()
                )
                .Grant(App, "contract.")
        );
        services.AddTasselliNotifications<ContractContext>(options =>
        {
            options.Locales = ["en"];
            options.DefaultLocale = "en";
            options.AllowedLinkOrigins = [AllowedOrigin];
        });
    }

    public static void Use(WebApplication app) => app.UseRateLimiter();

    public static void Map(WebApplication app) => app.MapTasselliNotifications("/notifications", Policy, RateLimit);

    // Published oldest first, so the list answers the last one first. The newest links to an origin the host allows
    // (AllowedLinkOrigins) and the Kit does not by default.
    public static async Task SeedAsync(IServiceProvider services, AuthenticationSubject reader)
    {
        IInboxPublisher publisher = services.GetRequiredService<IInboxPublisher>();
        for (int number = 1; number <= Seeded; number++)
        {
            await publisher.PublishAndSaveAsync(
                new InboxPublication(Scope, App, NoticeType, InboxAudience.ForSubject(reader), $"seed-{number}")
                {
                    Params = Json($$"""{"n":{{number}}}"""),
                    Tone = number % 2 == 0 ? InboxTone.Success : InboxTone.Info,
                    Link = number == Seeded ? $"{AllowedOrigin}/articles/{number}" : $"/inbox/{number}",
                }
            );
        }
        await publisher.PublishAndSaveAsync(
            new InboxPublication(OtherScope, App, MandatoryType, InboxAudience.ForSubject(reader), "seed-other")
        );
    }

    private static JsonElement Json(string value) => JsonDocument.Parse(value).RootElement.Clone();
}

internal sealed class ContractCatalog : ITranslationCatalogSource
{
    private static readonly Dictionary<string, string> Messages = new()
    {
        ["notice.title"] = "Notice {n}",
        ["notice.text"] = "Contract notice number {n}.",
        ["security.title"] = "Security",
        ["security.text"] = "Something changed in your account.",
    };

    public Task<TranslationCatalogSnapshot?> ReadAsync(TranslationCatalogScope scope, string locale, CancellationToken cancellationToken) =>
        Task.FromResult(
            scope.AppId == ContractNotifications.App && scope.TenantId is null && locale == "en"
                ? new TranslationCatalogSnapshot(scope, locale, "r1", Messages)
                : null
        );
}

// Every signed-in person reads the two contract scopes; any other scope has no reader.
internal sealed class ContractInboxAccess : IInboxAccess
{
    private static readonly string[] Readable = [ContractNotifications.Scope, ContractNotifications.OtherScope];

    public ValueTask<InboxReader?> ResolveReaderAsync(ClaimsPrincipal principal, string scope, CancellationToken cancellationToken) =>
        ValueTask.FromResult(
            Readable.Contains(scope)
            && principal.FindFirst(InteractiveSessionDefaults.AuthorityClaim)?.Value is { } authority
            && Guid.TryParse(principal.FindFirst(TasselliClaimTypes.UserId)?.Value, out Guid userId)
                ? new InboxReader(new AuthenticationSubject(authority, userId), [], "en")
                : null
        );

    public ValueTask<InboxGroupPage> ExpandAsync(string scope, string group, string? cursor, int limit, CancellationToken cancellationToken) =>
        ValueTask.FromResult(new InboxGroupPage([], null));

    public ValueTask<IReadOnlySet<AuthenticationSubject>> VisibleToAsync(string scope, InboxAudience audience, DateTimeOffset createdAt, IReadOnlyCollection<AuthenticationSubject> subjects, CancellationToken cancellationToken) =>
        ValueTask.FromResult<IReadOnlySet<AuthenticationSubject>>(subjects.ToHashSet());

    public ValueTask<IReadOnlySet<int>> VisibleItemsAsync(AuthenticationSubject subject, string scope, IReadOnlyList<(InboxAudience Audience, DateTimeOffset CreatedAt)> items, CancellationToken cancellationToken) =>
        ValueTask.FromResult<IReadOnlySet<int>>(Enumerable.Range(0, items.Count).ToHashSet());

    public ValueTask<IReadOnlySet<string>> GroupLocalesAsync(string scope, string group, CancellationToken cancellationToken) =>
        ValueTask.FromResult<IReadOnlySet<string>>(new HashSet<string>());

    public ValueTask<IReadOnlySet<string>> VisibleTypesAsync(AuthenticationSubject subject, string scope, IReadOnlyCollection<string> types, CancellationToken cancellationToken) =>
        ValueTask.FromResult<IReadOnlySet<string>>(types.ToHashSet());

    public ValueTask<IReadOnlyList<InboxScopeChoice>> ScopesAsync(ClaimsPrincipal principal, CancellationToken cancellationToken) =>
        ValueTask.FromResult<IReadOnlyList<InboxScopeChoice>>([new(ContractNotifications.Scope, "Contract inbox"), new(ContractNotifications.OtherScope, "Other")]);
}
