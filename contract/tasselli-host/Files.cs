// Files of the contract cases, a product stand-in: files through the BFF need nothing of Tasselli but its session and its
// step-up, so every supported version runs these routes. An upload is a form, read with ASP.NET Core's own form reader, or the
// raw bytes of one type; the answer names what arrived, with its SHA-256. One upload route takes a second factor younger than
// two minutes, or the session's elevation window. The signed route has no session: it checks an HMAC over the raw body.
using System.Collections.Concurrent;
using System.Security.Cryptography;
using System.Text;
using Tasselli.Application.Security.StrongAuthentication;
using Tasselli.Authentication.AspNetCore;

internal static class ContractFiles
{
    // The sender of the signed body and this host share it; the test is the sender.
    private static readonly byte[] SigningKey = Encoding.UTF8.GetBytes("contract-signed-body");
    private static readonly ConcurrentDictionary<Guid, StoredFile> Stored = new();
    private static readonly ConcurrentDictionary<string, int> Runs = new();

    public static void Map(WebApplication app)
    {
        app.MapPost("/contract/files", (HttpContext http, CancellationToken cancellationToken) => StoreAsync(http, cancellationToken))
            .RequireAuthorization();
        app.MapPost("/contract/files/sensitive", (HttpContext http, CancellationToken cancellationToken) => StoreAsync(http, cancellationToken))
            .RequireAuthorization()
            .RequireTasselliAssurance(AuthenticationAssurance.MultiFactor, TimeSpan.FromMinutes(2), allowElevation: true);
        app.MapGet("/contract/files/{id:guid}", (Guid id) => Stored.TryGetValue(id, out StoredFile? file)
                ? Results.File(file.Bytes, file.Type, file.Name)
                : Results.Json(Envelope.Failure("Contract.FileNotFound"), statusCode: StatusCodes.Status404NotFound))
            .RequireAuthorization();
        app.MapPost("/contract/files/signed", async (HttpContext http, CancellationToken cancellationToken) =>
        {
            byte[] body = await ReadAsync(http.Request.Body, cancellationToken);
            string signature = Convert.ToHexStringLower(HMACSHA256.HashData(SigningKey, body));
            return CryptographicOperations.FixedTimeEquals(
                Encoding.UTF8.GetBytes(http.Request.Headers["X-Contract-Signature"].ToString()),
                Encoding.UTF8.GetBytes(signature)
            )
                ? Results.Ok(Envelope.Of(new { length = body.Length }))
                : Results.Json(Envelope.Failure("Contract.SignatureRejected"), statusCode: StatusCodes.Status401Unauthorized);
        });
        // Test control: how often an upload route ran for one Idempotency-Key. A refused request never gets that far.
        app.MapGet("/contract/test/files/runs/{key}", (string key) => Results.Ok(new { runs = Runs.GetValueOrDefault(key) }));
    }

    private static async Task<IResult> StoreAsync(HttpContext http, CancellationToken cancellationToken)
    {
        Runs.AddOrUpdate(http.Request.Headers["Idempotency-Key"].ToString(), 1, (_, runs) => runs + 1);
        StoredFile file;
        string? title = null;
        if (http.Request.HasFormContentType)
        {
            IFormCollection form = await http.Request.ReadFormAsync(cancellationToken);
            if (form.Files.GetFile("file") is not { } part)
            {
                return Results.Json(Envelope.Failure("Contract.FileMissing"), statusCode: StatusCodes.Status400BadRequest);
            }
            title = form["title"];
            await using Stream content = part.OpenReadStream();
            file = new(await ReadAsync(content, cancellationToken), part.ContentType, part.FileName);
        }
        else
        {
            file = new(await ReadAsync(http.Request.Body, cancellationToken), http.Request.ContentType, null);
        }
        Guid id = Guid.NewGuid();
        Stored[id] = file;
        return Results.Ok(Envelope.Of(new
        {
            id,
            title,
            name = file.Name,
            type = file.Type,
            length = file.Bytes.Length,
            sha256 = Convert.ToHexStringLower(SHA256.HashData(file.Bytes)),
        }));
    }

    private static async Task<byte[]> ReadAsync(Stream source, CancellationToken cancellationToken)
    {
        using var buffer = new MemoryStream();
        await source.CopyToAsync(buffer, cancellationToken);
        return buffer.ToArray();
    }

    private sealed record StoredFile(byte[] Bytes, string? Type, string? Name);
}
