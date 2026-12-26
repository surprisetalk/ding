// Every value is set unconditionally: the tests read only committed data, never a secret from the shell.
for (
  const [k, v] of Object.entries({
    STRIPE_SECRET_KEY: "sk_test_mock_key",
    RESEND_API_KEY: "re_test_mock_key",
    EMAIL_TOKEN_SECRET: "test_secret",
    COOKIE_SECRET: "test_cookie_secret",
    KEY_WRAP_SECRET: "test_key_wrap_secret",
    DING_ORG_PK: "75c7c44d3e83efc8c132a6fc5ff9334fc2559c787f6608fec340ab25a270221c",
    DING_ORG_SK: JSON.stringify({
      kty: "OKP",
      crv: "Ed25519",
      d: "NABeVHyPQWWdaQvpli3ixdKtUYox7vboFd4U83kF2fQ",
      x: "dcfETT6D78jBMqb8X_kzT8JVnHh_Zgj-w0CrJaJwIhw",
      key_ops: ["sign"],
      ext: true,
    }),
    STRIPE_WEBHOOK_SECRET: "whsec_test_mock",
  })
) { Deno.env.set(k, v); }
