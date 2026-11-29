// A product stand-in, not a Tasselli route: a passkey sign-in for a person named first. Tasselli's own begin route
// makes discoverable options only; a product resolves the login itself and asks Tasselli for options that list that
// person's credentials (BeginPasskeyLoginAsync with the subject). Tasselli's own completion route then verifies the
// assertion against the challenge, which names the subject.
using Tasselli.Application.Security;
using Tasselli.Application.Security.StrongAuthentication;
using Tasselli.Authentication;
using Tasselli.Authentication.AspNetCore;
using Tasselli.Application.Security.Passwords;

internal sealed record PasskeyLoginBegin(string? Username);

internal static class ContractPasskeyLogin
{
    public static void Map(WebApplication app)
    {
        app.MapPost(
            "/contract/passkey-login/begin",
            async (HttpContext http, SessionHttpTransport transport, IAuthenticationAccountResolver accounts, AuthenticationActorScope scope, StrongAuthenticationService passkeys) =>
            {
                SessionClient client = transport.ReadCurrent(http);
                transport.ValidateBrowserWrite(http, client);
                PasskeyLoginBegin? input = await http.Request.ReadFromJsonAsync<PasskeyLoginBegin>();
                AuthenticationSubject? subject = input?.Username is { Length: > 0 and <= 256 } login ? await accounts.FindByLoginAsync(login, http.RequestAborted) : null;
                // As the product route does: an unknown person is refused, the Kit passes the refusal as it is.
                if (subject is null)
                {
                    return Results.Json(Envelope.Failure("Authentication.InvalidCredentials"), statusCode: StatusCodes.Status400BadRequest);
                }
                AuthenticationOptions options = await scope.RunAsAsync(
                    new AuthenticationActor(null, client.Binding, null, AuthenticationAssurance.None, null),
                    () => passkeys.BeginPasskeyLoginAsync(subject, http.RequestAborted)
                );
                return Results.Ok(Envelope.Of(new { options.ChallengeId, publicKey = System.Text.Json.JsonDocument.Parse(options.PublicKeyJson).RootElement, options.ExpiresAt }));
            }
        );
    }
}
