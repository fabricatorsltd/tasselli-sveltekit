// Tasselli 0.33's provider reauthentication (AddTasselliIdentityOidcReauthentication) for the stub provider, beside the
// product's own reauthentication stand-in: the contexts Tasselli's begin route makes go to Tasselli's authority, which
// writes the handoff the completion route reads; every other context keeps the product stand-in. Left out before 0.33.
using Tasselli.Application.Security.OpenIdConnect;
using Tasselli.Application.Security.StrongAuthentication;
using Tasselli.Authentication;
using Tasselli.Authentication.AspNetCore;
using Tasselli.Authentication.OpenIdConnect;

internal sealed class ContractProviderReauthentication(IHttpContextAccessor accessor, ContractOidcRecords records) : IOidcReauthenticationAuthority
{
    public static readonly AuthenticationSubject Person = new(ContractDefaults.Authority, ContractDefaults.ProviderOnlyUserId);

    // The session binding hash the product stand-ins put in their contexts (Program.cs, RuntimeLogin.cs); Tasselli's
    // begin route puts the hash of the session's client binding there.
    private static readonly string ProductSessionHash = new('a', 64);

    private readonly TasselliOidcReauthenticationAuthority _tasselli = new(accessor);
    private readonly ContractReauthentication _product = new(records);

    public static void AddServices(IServiceCollection services, OidcProvider provider)
    {
        // Registered after ContractOidc's stand-in, so this one answers; Tasselli's TryAdd keeps it.
        services.AddScoped<IOidcReauthenticationAuthority, ContractProviderReauthentication>();
        services.AddTasselliIdentityOidcReauthentication((http, providerId, context) =>
            http.RequestServices.GetRequiredService<OidcLoginBridge>().BeginAsync(
                http,
                providerId == provider.Id ? provider : throw new InvalidOperationException("Only the stub provider reauthenticates."),
                context
            )
        );
    }

    public Task AuthorizeAsync(OidcReauthenticationContext context, CancellationToken cancellationToken) =>
        context.SessionBindingHash == ProductSessionHash ? _product.AuthorizeAsync(context, cancellationToken) : _tasselli.AuthorizeAsync(context, cancellationToken);

    public Task CompleteAsync(ValidatedOidcReauthentication verification, CancellationToken cancellationToken) =>
        verification.Intent.Context.ContextId.StartsWith("tasselli.reauthentication:", StringComparison.Ordinal)
            ? _tasselli.CompleteAsync(verification, cancellationToken)
            : _product.CompleteAsync(verification, cancellationToken);
}
