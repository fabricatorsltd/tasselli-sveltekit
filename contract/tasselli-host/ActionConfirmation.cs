// Tasselli 0.34's action confirmation (AddTasselliActionConfirmation and its store) for the contract host, left out
// before 0.34. MapTasselliIdentity maps POST /action-confirmations/verify with it; the host maps no confirmable route
// of its own yet.
using Microsoft.EntityFrameworkCore;
using Tasselli.Authentication.AspNetCore;
using Tasselli.Authentication.EntityFrameworkCore;

internal static class ContractActionConfirmation
{
    public static void AddServices(IServiceCollection services)
    {
        // The store consumes a ticket through the scoped context and issues through the factory.
        services.AddScoped(provider => provider.GetRequiredService<IDbContextFactory<ContractContext>>().CreateDbContext());
        services.AddTasselliActionConfirmation();
        services.AddTasselliActionConfirmationStore<ContractContext>();
    }
}
