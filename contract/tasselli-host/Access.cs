// Tasselli 0.34's conditional access (AddTasselliAccess) for the contract host, left out before 0.34. The address comes
// from the BFF with the shared secret (ClientAddressSource.BffAuthenticated), accepted from the loopback peers the test
// connects from, so a private range has to be allowed. One host zone covers 203.0.113.0/24, the address the Kit's test
// events carry: a state read from there shows it as the recognized network, and one from another address stays outside
// every zone. A zone cannot overlap the BFF peers, so the loopback addresses are no zone. The host declares no rule,
// block or country list, so every point allows and the other contract tests see what they saw before; only the run of its own
// that asks for it (0.39 and later, CONTRACT_EVERY_REQUEST=1) refuses each request from outside the zone. With
// TasselliRememberedFactor the host also remembers a second factor in that zone and on any network.
using System.Collections.Immutable;
using Tasselli.Authentication.Access;
using Tasselli.Authentication.AspNetCore;
using Tasselli.Authentication.EntityFrameworkCore;
using Tasselli.Kernel.AspNetCore;

internal static class ContractAccess
{
    public const string ZoneId = "contract-network";
    public const string ZoneName = "Contract network";

    public static void AddServices(IServiceCollection services, string bffSecret)
    {
        services.AddTasselliAccess(access =>
        {
            access.AddressSource = ClientAddressSource.BffAuthenticated;
            // The host's own secret check for the OIDC bridge comes first in its pipeline, so the gate is placed there.
            access.AutoInstallGate = false;
            access.AllowPrivateRanges = true;
            access.BffPeers = ["127.0.0.0/8", "::1/128"];
            access.BffClientIp = new BffClientIpOptions { TrustBffClientIpHeader = true, BffClientIpSecret = bffSecret };
            access.HostZones = [new NetworkZone(ZoneId, ZoneName, ["203.0.113.0/24"])];
#if TASSELLI_EVERY_REQUEST
            if (Environment.GetEnvironmentVariable("CONTRACT_EVERY_REQUEST") == "1")
            {
                access.EvaluateEveryRequest = true;
                access.HostRules =
                [
                    new AccessRule("contract-in-zone", AccessPoint.Refresh, AccessOutcome.Deny)
                    {
                        Zone = ZoneCondition.OutsideZone,
                        ZoneId = ZoneId,
                    },
                ];
            }
#endif
#if TASSELLI_REMEMBERED_FACTOR
            // A second factor is remembered inside the zone (bound to it) and, with AnyNetwork, anywhere else (not bound).
            access.RememberedFactor = new RememberedFactorOptions
            {
                AcknowledgeWeakerLogin = true,
                AnyNetwork = true,
                AcknowledgeAnyNetworkLogin = true,
                Zones = [ZoneId],
                Lifetime = TimeSpan.FromDays(7),
            };
#endif
        });
        services.AddTasselliAccessStore<ContractContext>();
    }

    // Reads the runtime blocks again, stamped with the clock the test moved.
    public static async Task RefreshAsync(IServiceProvider services, TimeProvider clock)
    {
        using var refresher = new AccessBlockRefresher(services.GetRequiredService<IAccessPolicyStore>(), services.GetRequiredService<AccessPolicySnapshot>(), clock);
        await refresher.RefreshAsync(CancellationToken.None);
    }
}
