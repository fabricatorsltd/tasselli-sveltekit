<svelte:head>
  <title>Sign in | Acme Docs</title>
  <meta name="description" content="Sign in to manage your Acme projects." />
</svelte:head>

<main>
  <h1>Sign in</h1>
  <p>Enter your email address to receive a sign-in link and manage your Acme projects.</p>
  <form method="get" action="/account">
    <label for="email">Email address</label>
    <input id="email" name="email" type="email" autocomplete="email" />
    <button type="submit">Send the link</button>
  </form>
</main>
