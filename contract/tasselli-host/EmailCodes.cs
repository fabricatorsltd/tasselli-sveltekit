// Tasselli 0.30's email confirmation for the contract host, compiled only for a 0.30 run (TasselliEmailCodes=true):
// the routes of MapTasselliEmailConfirmation for the signed-in main person, a synthetic outbox and the product's
// target port. CONTRACT_EMAIL_MODE picks the configuration of this host process: numeric or alphanumeric codes, links,
// or restricted (after seeding, a password policy longer than the seeded password, so every sign-in is
// PasswordChangeRequired).
// These are stand-ins for product code, not Tasselli behaviour.
using System.Collections.Concurrent;
using System.Security.Cryptography;
using Tasselli.Application.Security.OneTimeIntents;
using Tasselli.Application.Security.Passwords;
using Tasselli.Application.Security.StrongAuthentication;
using Tasselli.Authentication;
using Tasselli.Authentication.AspNetCore;
using Microsoft.Extensions.Options;

internal static class ContractEmailCodes
{
    public static string Mode => Environment.GetEnvironmentVariable("CONTRACT_EMAIL_MODE") ?? "numeric";

    public static void AddServices(IServiceCollection services)
    {
        var confirmations = new ContractConfirmations();
        services.AddSingleton(confirmations);
        services.AddSingleton<IEmailConfirmationMailer>(confirmations);
        services.AddSingleton<IEmailConfirmationTarget>(confirmations);
        services.AddTasselliEmailConfirmation(options =>
        {
            options.Mode = Mode == "link" ? EmailConfirmationMode.Link : EmailConfirmationMode.Code;
            options.CodeFormat = Mode == "alphanumeric" ? OneTimeCodeFormat.Alphanumeric : OneTimeCodeFormat.Numeric;
            options.CodeKey = [.. RandomNumberGenerator.GetBytes(32)];
            // The shortest lifetimes Tasselli allows, so the test moves the host clock past them.
            options.CodeLifetime = TimeSpan.FromMinutes(2);
            options.LinkLifetime = TimeSpan.FromMinutes(5);
            options.MinimumDuration = TimeSpan.Zero;
            // Far above what the test sends, so a silent throttle never turns a request into a fake challenge.
            options.AccountLimits = [new(TimeSpan.FromHours(1), 1000)];
            options.AddressLimits = [new(TimeSpan.FromHours(1), 1000)];
        });
    }

    // Restricted mode: once the seeded passwords are set, the policy asks for more than they have, so every sign-in is
    // PasswordChangeRequired. The options monitors hand out one instance, which the policy provider reads per call.
    public static void RestrictAfterSeeding(IServiceProvider provider)
    {
        if (Mode != "restricted")
        {
            return;
        }
        PasswordCredentialOptions identity = provider.GetRequiredService<IOptionsMonitor<TasselliIdentityOptions>>().CurrentValue.Password;
        PasswordCredentialOptions passwords = provider.GetRequiredService<IOptionsMonitor<PasswordCredentialOptions>>().CurrentValue;
        foreach (PasswordCredentialOptions options in new[] { identity, passwords })
        {
            options.MinimumLength = 64;
            options.MinimumLengthWithSecondFactor = 64;
            options.Enforcement = PasswordPolicyEnforcement.RequireChangeAtLogin;
        }
    }

    public static void Map(WebApplication app, AuthenticationSubject subject)
    {
        app.MapTasselliEmailConfirmation();
        ContractConfirmations confirmations = app.Services.GetRequiredService<ContractConfirmations>();
        // Test control: the main person's pending address, the synthetic outbox and the addresses confirmed.
        app.MapPost(
            "/contract/test/email-confirmation/pending",
            (PendingAddress pending) =>
            {
                // An empty address leaves the person with none pending.
                if (pending.Address.Length == 0)
                {
                    confirmations.Pending.TryRemove(subject, out _);
                }
                else
                {
                    confirmations.Pending[subject] = pending.Address;
                }
                return Results.NoContent();
            }
        );
        app.MapGet(
            "/contract/test/email-confirmation/outbox",
            (string to) => Results.Ok(confirmations.Sent.Where(mail => mail.Address == to).Select(mail => new { mail.Mode, mail.Code, mail.DisplayCode, mail.Token }))
        );
        app.MapGet("/contract/test/email-confirmation/confirmed", () => Results.Ok(confirmations.Confirmed.ToArray()));
    }
}

internal sealed record PendingAddress(string Address);

internal sealed record ContractConfirmationMail(string Address, string Mode, string? Code, string? DisplayCode, string? Token);

internal sealed class ContractConfirmations : IEmailConfirmationMailer, IEmailConfirmationTarget
{
    public ConcurrentDictionary<AuthenticationSubject, string> Pending { get; } = new();

    public ConcurrentQueue<ContractConfirmationMail> Sent { get; } = new();

    public ConcurrentQueue<string> Confirmed { get; } = new();

    public Task SendAsync(EmailConfirmationMessage message, CancellationToken cancellationToken)
    {
        Sent.Enqueue(
            new(message.Address, message.Mode == EmailConfirmationMode.Code ? "code" : "link", message.Code, message.DisplayCode, message.Token)
        );
        return Task.CompletedTask;
    }

    public Task<string?> PendingAddressAsync(AuthenticationSubject subject, CancellationToken cancellationToken) =>
        Task.FromResult(Pending.TryGetValue(subject, out string? address) ? address : null);

    public Task ConfirmedAsync(AuthenticationSubject subject, string address, CancellationToken cancellationToken)
    {
        Confirmed.Enqueue(address);
        Pending.TryRemove(new KeyValuePair<AuthenticationSubject, string>(subject, address));
        return Task.CompletedTask;
    }
}
