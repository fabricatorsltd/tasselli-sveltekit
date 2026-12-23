// Tasselli 0.39's QR approval with the device key (AddTasselliDeviceKeyApprovals, RFC 0011) for the contract host, left out
// before 0.39 and registered only in a run of its own (CONTRACT_DEVICE_KEY_APPROVAL=1): it needs account changes in
// FreshFactor mode, which every other run but one keeps off. One native client, `ios`, holds the device keys; the test signs
// as its app.
using Tasselli.Application.Security.StrongAuthentication;
using Tasselli.Authentication;
using Tasselli.Authentication.AspNetCore;

internal static class ContractDeviceKeyApproval
{
    private const StrongAuthenticationMethods Methods =
        StrongAuthenticationMethods.DeviceKey | StrongAuthenticationMethods.DeviceKeyApproval;

    public static void AddServices(IServiceCollection services)
    {
        if (Environment.GetEnvironmentVariable("CONTRACT_DEVICE_KEY_APPROVAL") != "1")
        {
            return;
        }
        services.Configure<StrongAuthenticationOptions>(options => options.Methods |= Methods);
        services.Configure<SessionHttpOptions>(options =>
            options.NativeClients = [new NativeSessionClient("ios", NativePlatform.Ios, "TEAMID.test.contract.app", [], [])]
        );
        services.Configure<TasselliIdentityOptions>(options =>
        {
            options.StepUpMethods |= Methods;
            options.Mfa.AllowedFactors |= Methods;
            // A login asks for the approval only where MFA is required.
            options.Mfa.Required = true;
            options.AllowRecoveryFactorReplacement = true;
            options.AccountChange.Mode = AccountChangeMode.FreshFactor;
        });
        services.AddTasselliDeviceKeys(options => options.Clients = ["ios"]);
        services.AddTasselliDeviceKeyApprovals(options => options.Link = "https://phone.contract.test/approve");
    }
}
