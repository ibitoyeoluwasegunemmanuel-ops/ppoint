import { useCallback, useEffect, useMemo, useState } from 'react';
import api from '../services/api';
import { PP } from '../styles/tokens';

const TOKEN_KEY = 'developer_token';

const card = {
  background: PP.card,
  border: `1px solid ${PP.line}`,
  borderRadius: 18,
  padding: 20,
  minWidth: 0,
  boxSizing: 'border-box',
};

const input = {
  width: '100%',
  padding: '12px 14px',
  borderRadius: 12,
  border: `1px solid ${PP.lineStrong}`,
  background: PP.surface,
  color: PP.text,
  fontSize: 14,
  fontFamily: PP.font,
  outline: 'none',
  boxSizing: 'border-box',
};

const label = {
  display: 'block',
  fontSize: 12,
  fontWeight: 700,
  color: PP.text2,
  marginBottom: 6,
};

const button = (variant = 'primary') => ({
  padding: '11px 16px',
  borderRadius: 12,
  border: variant === 'ghost' ? `1px solid ${PP.lineStrong}` : 'none',
  background: variant === 'primary' ? PP.yellow : variant === 'danger' ? PP.redSoft : PP.surface,
  color: variant === 'primary' ? '#0A0B0D' : variant === 'danger' ? PP.red : PP.text,
  fontWeight: 700,
  fontSize: 13,
  fontFamily: PP.font,
  cursor: 'pointer',
});

const tabButton = (active) => ({
  padding: '10px 14px',
  borderRadius: 10,
  border: 'none',
  background: active ? PP.yellowSoft : 'transparent',
  color: active ? PP.yellow : PP.text2,
  fontWeight: 700,
  fontSize: 13,
  cursor: 'pointer',
  whiteSpace: 'nowrap',
});

const statusColor = (status) => {
  if (status === 'active' || status === 'approved') return PP.green;
  if (status === 'pending' || status === 'pending_payment') return PP.amber;
  return PP.red;
};

const formatDate = (value) => {
  if (!value) return 'Never';
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? 'Never' : parsed.toLocaleString();
};

const copyText = async (text) => {
  if (!text) return;
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    // Clipboard can be blocked by the browser. The text stays selectable.
  }
};

function ErrorBanner({ message }) {
  if (!message) return null;
  return (
    <div style={{ background: PP.redSoft, border: `1px solid ${PP.red}`, color: PP.red, borderRadius: 12, padding: '10px 14px', fontSize: 13, marginBottom: 14 }}>
      {message}
    </div>
  );
}

function AuthPanel({ onAuthenticated }) {
  const initialResetToken = useMemo(() => new URLSearchParams(window.location.search).get('resetToken') || '', []);
  const [mode, setMode] = useState(initialResetToken ? 'reset' : 'login');
  const [plans, setPlans] = useState([]);
  const [form, setForm] = useState({
    email: '',
    password: '',
    companyName: '',
    website: '',
    planSlug: 'starter',
    billingCountry: 'NG',
  });
  const [resetToken, setResetToken] = useState(initialResetToken);
  const [newPassword, setNewPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  useEffect(() => {
    api.get('/developers/plans')
      .then((res) => {
        const list = res.data?.data || [];
        setPlans(list);
        if (list.length && !list.some((plan) => plan.slug === form.planSlug)) {
          setForm((previous) => ({ ...previous, planSlug: list[0].slug }));
        }
      })
      .catch(() => setPlans([]));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const update = (field) => (event) => setForm((previous) => ({ ...previous, [field]: event.target.value }));

  const switchMode = (nextMode) => {
    setMode(nextMode);
    setError('');
    setNotice('');
  };

  const handleSubmit = async (event) => {
    event.preventDefault();
    setBusy(true);
    setError('');
    setNotice('');
    try {
      if (mode === 'forgot') {
        const response = await api.post('/developers/forgot-password', { email: form.email });
        setNotice(response.data?.message || 'If that email belongs to a developer account, password reset instructions have been emailed.');
        return;
      }
      if (mode === 'register') {
        const register = await api.post('/developers/register', {
          companyName: form.companyName,
          website: form.website,
          email: form.email,
          password: form.password,
          planSlug: form.planSlug,
          billingCountry: form.billingCountry,
        });
        const createdKey = register.data?.data?.api_key || register.data?.api_key || '';
        const login = await api.post('/developers/login', { email: form.email, password: form.password });
        const token = login.data?.data?.token;
        if (!token) throw new Error('Login did not return a session token.');
        onAuthenticated(token, createdKey);
        return;
      }

      const login = await api.post('/developers/login', { email: form.email, password: form.password });
      const token = login.data?.data?.token;
      if (!token) throw new Error('Login did not return a session token.');
      onAuthenticated(token, '');
    } catch (requestError) {
      setError(requestError?.response?.data?.message || requestError?.response?.data?.error || requestError.message || 'Request failed.');
    } finally {
      setBusy(false);
    }
  };

  const handleResetPassword = async (event) => {
    event.preventDefault();
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const response = await api.post('/developers/reset-password', { token: resetToken, password: newPassword });
      setNotice(response.data?.message || 'Developer password reset successful.');
      setResetToken('');
      setNewPassword('');
      setForm((previous) => ({ ...previous, password: '' }));
      setMode('login');
      if (window.location.search.includes('resetToken=')) {
        window.history.replaceState({}, '', '/developers');
      }
    } catch (requestError) {
      setError(requestError?.response?.data?.message || requestError?.response?.data?.error || requestError.message || 'Unable to reset password.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div style={{ minHeight: '100dvh', background: PP.bg, color: PP.text, fontFamily: PP.font, padding: '32px 16px' }}>
      <div style={{ maxWidth: 980, margin: '0 auto' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12, flexWrap: 'wrap', marginBottom: 28 }}>
          <div>
            <div style={{ fontSize: 12, letterSpacing: 1.5, color: PP.yellow, fontWeight: 800 }}>PPOINT DEVELOPERS</div>
            <h1 style={{ margin: '6px 0 0', fontSize: 30, letterSpacing: -0.6 }}>Address API for your platform</h1>
            <p style={{ margin: '8px 0 0', color: PP.text2, fontSize: 14, maxWidth: 560 }}>
              Verify P-Point codes, generate locations, calculate routes, and track usage with your own API key.
            </p>
          </div>
          <a href="/" style={{ ...button('ghost'), textDecoration: 'none' }}>
            Back to site
          </a>
        </div>

        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(280px, 1fr))', gap: 18 }}>
          <section style={card}>
            {mode === 'reset' ? (
              <div>
                <h2 style={{ margin: '0 0 8px', fontSize: 20 }}>Reset your password</h2>
                <p style={{ margin: '0 0 16px', color: PP.text2, fontSize: 13 }}>
                  Enter a new password for your developer account. The reset link works once and expires after 30 minutes.
                </p>
                {notice && <p style={{ margin: '0 0 14px', color: PP.green, fontSize: 13 }}>{notice}</p>}
                <ErrorBanner message={error} />
                <form onSubmit={handleResetPassword} style={{ display: 'grid', gap: 14 }}>
                  <div>
                    <label style={label}>Reset token</label>
                    <input style={input} value={resetToken} onChange={(event) => setResetToken(event.target.value)} required placeholder="Paste reset token or open the email link" />
                  </div>
                  <div>
                    <label style={label}>New password (min 8 characters)</label>
                    <input style={input} type="password" value={newPassword} onChange={(event) => setNewPassword(event.target.value)} required minLength={8} placeholder="••••••••" />
                  </div>
                  <button type="submit" disabled={busy} style={{ ...button('primary'), opacity: busy ? 0.6 : 1 }}>
                    {busy ? 'Please wait…' : 'Reset password'}
                  </button>
                  <button type="button" onClick={() => switchMode('login')} style={button('ghost')}>Back to login</button>
                </form>
              </div>
            ) : (
              <>
                <div style={{ display: 'flex', gap: 8, marginBottom: 18, flexWrap: 'wrap' }}>
                  <button type="button" onClick={() => switchMode('login')} style={tabButton(mode === 'login')}>Login</button>
                  <button type="button" onClick={() => switchMode('register')} style={tabButton(mode === 'register')}>Create account</button>
                  <button type="button" onClick={() => switchMode('forgot')} style={tabButton(mode === 'forgot')}>Forgot password</button>
                </div>
                {notice && <p style={{ margin: '0 0 14px', color: PP.green, fontSize: 13 }}>{notice}</p>}
                <ErrorBanner message={error} />
                <form onSubmit={handleSubmit} style={{ display: 'grid', gap: 14 }}>
                  {mode === 'register' && (
                    <>
                      <div>
                        <label style={label}>Company name</label>
                        <input style={input} value={form.companyName} onChange={update('companyName')} required placeholder="Acme Logistics" />
                      </div>
                      <div>
                        <label style={label}>Website</label>
                        <input style={input} type="url" value={form.website} onChange={update('website')} required placeholder="https://acme.example" />
                      </div>
                    </>
                  )}
                  <div>
                    <label style={label}>Email</label>
                    <input style={input} type="email" value={form.email} onChange={update('email')} required placeholder="dev@acme.example" />
                  </div>
                  {mode !== 'forgot' && (
                    <div>
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                        <label style={label}>Password {mode === 'register' ? '(min 8 characters)' : ''}</label>
                        {mode === 'login' && (
                          <button type="button" onClick={() => switchMode('forgot')} style={{ ...button('ghost'), padding: '4px 8px', fontSize: 11 }}>Forgot password?</button>
                        )}
                      </div>
                      <input style={input} type="password" value={form.password} onChange={update('password')} required minLength={8} placeholder="••••••••" />
                    </div>
                  )}
                  {mode === 'register' && (
                    <>
                      <div>
                        <label style={label}>Plan</label>
                        <select style={input} value={form.planSlug} onChange={update('planSlug')}>
                          {(plans.length ? plans : []).map((plan) => (
                            <option key={plan.slug} value={plan.slug}>
                              {plan.name} — {plan.request_limit === null ? 'Unlimited' : `${Number(plan.request_limit).toLocaleString()} requests/month`}
                            </option>
                          ))}
                        </select>
                      </div>
                      <div>
                        <label style={label}>Billing country</label>
                        <select style={input} value={form.billingCountry} onChange={update('billingCountry')}>
                          <option value="NG">Nigeria (NGN)</option>
                          <option value="US">United States (USD)</option>
                          <option value="GH">Ghana (USD)</option>
                          <option value="KE">Kenya (USD)</option>
                          <option value="ZA">South Africa (USD)</option>
                        </select>
                      </div>
                    </>
                  )}
                  <button type="submit" disabled={busy} style={{ ...button('primary'), opacity: busy ? 0.6 : 1 }}>
                    {busy ? 'Please wait…' : mode === 'register' ? 'Create developer account' : mode === 'forgot' ? 'Send reset link' : 'Login to dashboard'}
                  </button>
                </form>
              </>
            )}
          </section>

          <section style={card}>
            <h2 style={{ margin: '0 0 12px', fontSize: 18 }}>Available plans</h2>
            {plans.length === 0 ? (
              <p style={{ color: PP.text3, fontSize: 13 }}>Plan list is loading.</p>
            ) : (
              <div style={{ display: 'grid', gap: 10 }}>
                {plans.map((plan) => (
                  <div key={plan.slug} style={{ border: `1px solid ${PP.line}`, borderRadius: 14, padding: 14, background: PP.surface }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', gap: 10 }}>
                      <strong>{plan.name}</strong>
                      <span style={{ color: PP.yellow, fontWeight: 800, fontSize: 13 }}>
                        {form.billingCountry === 'NG' ? `₦${Number(plan.price_ngn).toLocaleString()}` : `$${Number(plan.price_usd).toLocaleString()}`}
                      </span>
                    </div>
                    <div style={{ color: PP.text2, fontSize: 12, marginTop: 6 }}>{plan.description}</div>
                    <div style={{ color: PP.text3, fontSize: 12, marginTop: 8 }}>
                      {plan.request_limit === null ? 'Unlimited requests' : `${Number(plan.request_limit).toLocaleString()} requests / month`} · {Number(plan.rate_limit_per_minute || 0).toLocaleString()} req/min
                    </div>
                  </div>
                ))}
              </div>
            )}
            <p style={{ color: PP.text3, fontSize: 12, marginTop: 14 }}>
              New accounts start as pending payment. Submit a payment reference in Billing. Admin approval activates API access.
            </p>
          </section>
        </div>
      </div>
    </div>
  );
}

function StatCard({ title, value, hint, color = PP.text }) {
  return (
    <div style={{ ...card, padding: 16 }}>
      <div style={{ fontSize: 12, color: PP.text3, fontWeight: 700 }}>{title}</div>
      <div style={{ fontSize: 26, fontWeight: 800, marginTop: 6, color }}>{value}</div>
      {hint && <div style={{ fontSize: 12, color: PP.text3, marginTop: 4 }}>{hint}</div>}
    </div>
  );
}

function DeveloperDashboard({ token, onLogout, initialKey }) {
  const [dashboard, setDashboard] = useState(null);
  const [keys, setKeys] = useState([]);
  const [usage, setUsage] = useState(null);
  const [payments, setPayments] = useState([]);
  const [enterpriseRequests, setEnterpriseRequests] = useState([]);
  const [plans, setPlans] = useState([]);
  const [tab, setTab] = useState('overview');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [revealedKey, setRevealedKey] = useState(initialKey || '');
  const [newKeyForm, setNewKeyForm] = useState({ name: '', environment: 'live' });
  const [paymentForm, setPaymentForm] = useState({ planSlug: '', paymentMethod: 'bank_transfer', proofReference: '', proofName: '' });
  const [enterpriseForm, setEnterpriseForm] = useState({ expectedMonthlyRequests: '', useCase: '' });

  const headers = useMemo(() => ({ Authorization: `Bearer ${token}` }), [token]);

  const loadAll = useCallback(async () => {
    setError('');
    try {
      const [dashboardRes, keysRes, usageRes, paymentsRes, enterpriseRes, plansRes] = await Promise.all([
        api.get('/developers/dashboard', { headers }),
        api.get('/developers/api-keys', { headers }),
        api.get('/developers/usage?days=30', { headers }),
        api.get('/developers/payments', { headers }),
        api.get('/developers/enterprise-requests', { headers }),
        api.get('/developers/plans'),
      ]);
      const nextDashboard = dashboardRes.data?.data || null;
      setDashboard(nextDashboard);
      setKeys(keysRes.data?.data || []);
      setUsage(usageRes.data?.data || null);
      setPayments(paymentsRes.data?.data || []);
      setEnterpriseRequests(enterpriseRes.data?.data || []);
      setPlans(plansRes.data?.data || []);
      if (nextDashboard?.plan?.slug) {
        setPaymentForm((previous) => ({ ...previous, planSlug: previous.planSlug || nextDashboard.plan.slug }));
      }
    } catch (requestError) {
      if (requestError?.response?.status === 401) {
        onLogout();
        return;
      }
      setError(requestError?.response?.data?.error || requestError?.response?.data?.message || 'Could not load developer data.');
    } finally {
      setLoading(false);
    }
  }, [headers, onLogout]);

  useEffect(() => {
    loadAll();
  }, [loadAll]);

  const refresh = async () => {
    try {
      const [keysRes, usageRes, paymentsRes, dashboardRes, enterpriseRes, plansRes] = await Promise.all([
        api.get('/developers/api-keys', { headers }),
        api.get('/developers/usage?days=30', { headers }),
        api.get('/developers/payments', { headers }),
        api.get('/developers/dashboard', { headers }),
        api.get('/developers/enterprise-requests', { headers }),
        api.get('/developers/plans'),
      ]);
      setKeys(keysRes.data?.data || []);
      setUsage(usageRes.data?.data || null);
      setPayments(paymentsRes.data?.data || []);
      setDashboard(dashboardRes.data?.data || null);
      setEnterpriseRequests(enterpriseRes.data?.data || []);
      setPlans(plansRes.data?.data || []);
    } catch (requestError) {
      setError(requestError?.response?.data?.error || 'Could not refresh data.');
    }
  };

  const handleCreateKey = async (event) => {
    event.preventDefault();
    setError('');
    setNotice('');
    try {
      const response = await api.post('/developers/api-keys', newKeyForm, { headers });
      setRevealedKey(response.data?.data?.api_key || '');
      setNotice('API key created. Copy it now. It is shown only once.');
      setNewKeyForm({ name: '', environment: 'live' });
      await refresh();
    } catch (requestError) {
      setError(requestError?.response?.data?.error || 'Could not create API key.');
    }
  };

  const handleRevokeKey = async (keyId) => {
    setError('');
    try {
      await api.delete(`/developers/api-keys/${keyId}`, { headers });
      setNotice('API key revoked.');
      await refresh();
    } catch (requestError) {
      setError(requestError?.response?.data?.error || 'Could not revoke API key.');
    }
  };

  const handleRotateKey = async (keyId) => {
    setError('');
    try {
      const response = await api.post(`/developers/api-keys/${keyId}/rotate`, {}, { headers });
      setRevealedKey(response.data?.data?.api_key || '');
      setNotice('API key rotated. Copy the new key now. It is shown only once.');
      await refresh();
    } catch (requestError) {
      setError(requestError?.response?.data?.error || 'Could not rotate API key.');
    }
  };

  const handleSubmitPayment = async (event) => {
    event.preventDefault();
    setError('');
    setNotice('');
    if (!paymentForm.planSlug || !paymentForm.proofReference) {
      setError('Choose a plan and enter the payment reference.');
      return;
    }
    try {
      await api.post('/developers/payments', paymentForm, { headers });
      setNotice('Payment proof submitted. Admin review is pending.');
      setPaymentForm((previous) => ({ ...previous, proofReference: '', proofName: '' }));
      await refresh();
    } catch (requestError) {
      setError(requestError?.response?.data?.error || 'Could not submit payment proof.');
    }
  };

  const handleSubmitEnterprise = async (event) => {
    event.preventDefault();
    setError('');
    setNotice('');
    try {
      await api.post('/developers/enterprise-request', {
        expectedMonthlyRequests: Number(enterpriseForm.expectedMonthlyRequests || 0),
        useCase: enterpriseForm.useCase,
      }, { headers });
      setNotice('Enterprise access request submitted.');
      setEnterpriseForm({ expectedMonthlyRequests: '', useCase: '' });
      await refresh();
    } catch (requestError) {
      setError(requestError?.response?.data?.error || 'Could not submit enterprise request.');
    }
  };

  if (loading) {
    return (
      <div style={{ minHeight: '100dvh', background: PP.bg, color: PP.text2, fontFamily: PP.font, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
        Loading developer dashboard…
      </div>
    );
  }

  const developer = dashboard?.developer;
  const plan = dashboard?.plan;
  const analytics = usage?.analytics;
  const monthlyUsage = usage?.usage || dashboard?.usage;
  const apiBase = dashboard?.api_base_url || `${window.location.origin}/api/v1`;

  const tabs = [
    { id: 'overview', label: 'Overview' },
    { id: 'keys', label: 'API Keys' },
    { id: 'usage', label: 'Usage' },
    { id: 'billing', label: 'Billing' },
    { id: 'docs', label: 'Docs' },
  ];

  return (
    <div style={{ minHeight: '100dvh', background: PP.bg, color: PP.text, fontFamily: PP.font, paddingBottom: 48 }}>
      <div style={{ maxWidth: 1120, margin: '0 auto', padding: '24px 16px 0', minWidth: 0 }}>
        <header style={{ display: 'flex', justifyContent: 'space-between', gap: 16, alignItems: 'flex-start', flexWrap: 'wrap', marginBottom: 20 }}>
          <div>
            <div style={{ fontSize: 12, letterSpacing: 1.4, color: PP.yellow, fontWeight: 800 }}>PPOINT DEVELOPER PORTAL</div>
            <h1 style={{ margin: '6px 0 0', fontSize: 28, letterSpacing: -0.5 }}>{developer?.company_name || 'Developer account'}</h1>
            <div style={{ marginTop: 8, display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
              <span style={{ padding: '4px 10px', borderRadius: 999, fontSize: 12, fontWeight: 800, color: statusColor(developer?.status), background: `${statusColor(developer?.status)}22` }}>
                {String(developer?.status || 'unknown').replace('_', ' ').toUpperCase()}
              </span>
              <span style={{ fontSize: 12, color: PP.text3 }}>{developer?.developer_id} · {developer?.email}</span>
              {developer?.plan_slug && <span style={{ fontSize: 12, color: PP.yellow }}>{plan?.name || developer.plan_slug}</span>}
            </div>
          </div>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <button type="button" style={button('ghost')} onClick={refresh}>Refresh</button>
            <button type="button" style={button('ghost')} onClick={onLogout}>Logout</button>
          </div>
        </header>

        {developer?.status !== 'active' && (
          <div style={{ background: PP.yellowSoft, border: `1px solid ${PP.yellow}`, color: PP.text, borderRadius: 14, padding: '12px 16px', fontSize: 13, marginBottom: 16 }}>
            Your account is <strong>{String(developer?.status || '').replace('_', ' ')}</strong>. API keys cannot call endpoints until you submit payment proof in Billing and an admin approves it.
          </div>
        )}

        {revealedKey && (
          <div style={{ background: PP.greenSoft, border: `1px solid ${PP.green}`, borderRadius: 14, padding: 16, marginBottom: 16 }}>
            <div style={{ fontSize: 13, fontWeight: 800, color: PP.green, marginBottom: 6 }}>Your API key is shown once</div>
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
              <code style={{ flex: '1 1 280px', wordBreak: 'break-all', background: PP.bg, borderRadius: 10, padding: '10px 12px', color: PP.yellow, fontFamily: PP.mono, fontSize: 12 }}>{revealedKey}</code>
              <button type="button" style={button('primary')} onClick={() => copyText(revealedKey)}>Copy key</button>
              <button type="button" style={button('ghost')} onClick={() => setRevealedKey('')}>Hide</button>
            </div>
          </div>
        )}

        <ErrorBanner message={error} />
        {notice && (
          <div style={{ background: PP.greenSoft, border: `1px solid ${PP.green}`, color: PP.green, borderRadius: 12, padding: '10px 14px', fontSize: 13, marginBottom: 14 }}>
            {notice}
          </div>
        )}

        <nav style={{ display: 'flex', gap: 6, overflowX: 'auto', maxWidth: '100%', paddingBottom: 10, marginBottom: 16, borderBottom: `1px solid ${PP.line}` }}>
          {tabs.map((item) => (
            <button key={item.id} type="button" onClick={() => setTab(item.id)} style={tabButton(tab === item.id)}>{item.label}</button>
          ))}
        </nav>

        {tab === 'overview' && (
          <div style={{ display: 'grid', gap: 16 }}>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(170px, 1fr))', gap: 12 }}>
              <StatCard title="Monthly requests" value={Number(monthlyUsage?.request_count || 0).toLocaleString()} hint={monthlyUsage?.request_limit === null ? 'Unlimited plan' : `${Number(monthlyUsage?.request_limit || 0).toLocaleString()} included this month`} color={PP.yellow} />
              <StatCard title="Remaining" value={monthlyUsage?.remaining_requests === 'Unlimited' ? 'Unlimited' : Number(monthlyUsage?.remaining_requests || 0).toLocaleString()} hint={`Resets monthly (${monthlyUsage?.month || 'current month'})`} />
              <StatCard title="Rate limit" value={`${Number(plan?.rate_limit_per_minute || 0).toLocaleString()}/min`} hint="Per API key" color={PP.blue} />
              <StatCard title="API keys" value={String(developer?.active_api_key_count ?? keys.filter((key) => key.status === 'active').length)} hint="Active keys" color={PP.green} />
            </div>

            <section style={card}>
              <h2 style={{ margin: '0 0 10px', fontSize: 18 }}>Quick start</h2>
              <p style={{ margin: '0 0 12px', color: PP.text2, fontSize: 13 }}>
                Send your key in the <code style={{ color: PP.yellow }}>X-API-Key</code> header. The base URL is <code style={{ color: PP.yellow }}>{apiBase}</code>.
              </p>
              <pre style={{ margin: 0, padding: 14, borderRadius: 12, background: PP.bg, color: PP.green, overflowX: 'auto', maxWidth: '100%', boxSizing: 'border-box', fontSize: 12, fontFamily: PP.mono }}>
{`curl "${apiBase}/addresses/PPT-NG-LAG-IKD-1234" \\
  -H "X-API-Key: YOUR_API_KEY"`}
              </pre>
              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 12 }}>
                <button type="button" style={button('ghost')} onClick={() => setTab('keys')}>Manage API keys</button>
                <button type="button" style={button('ghost')} onClick={() => setTab('docs')}>View endpoints</button>
                <button type="button" style={button('ghost')} onClick={() => setTab('billing')}>Billing and plans</button>
              </div>
            </section>

            {dashboard?.support_contacts && (
              <section style={card}>
                <h2 style={{ margin: '0 0 8px', fontSize: 16 }}>Support</h2>
                <div style={{ fontSize: 13, color: PP.text2, lineHeight: 1.7 }}>
                  <div>Email: {dashboard.support_contacts.support_email}</div>
                  <div>Phone: {dashboard.support_contacts.support_phone_number}</div>
                </div>
              </section>
            )}
          </div>
        )}

        {tab === 'keys' && (
          <div style={{ display: 'grid', gap: 16 }}>
            <section style={card}>
              <h2 style={{ margin: '0 0 12px', fontSize: 18 }}>Create API key</h2>
              <form onSubmit={handleCreateKey} style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: 12, alignItems: 'end' }}>
                <div>
                  <label style={label}>Key name</label>
                  <input style={input} value={newKeyForm.name} onChange={(event) => setNewKeyForm((previous) => ({ ...previous, name: event.target.value }))} placeholder="Production server" />
                </div>
                <div>
                  <label style={label}>Environment</label>
                  <select style={input} value={newKeyForm.environment} onChange={(event) => setNewKeyForm((previous) => ({ ...previous, environment: event.target.value }))}>
                    <option value="live">Live</option>
                    <option value="test">Test</option>
                  </select>
                </div>
                <button type="submit" style={button('primary')}>Create key</button>
              </form>
            </section>

            <section style={card}>
              <h2 style={{ margin: '0 0 12px', fontSize: 18 }}>Your API keys</h2>
              {keys.length === 0 ? (
                <p style={{ color: PP.text3, fontSize: 13 }}>No API keys yet. Create one above.</p>
              ) : (
                <div style={{ display: 'grid', gap: 10 }}>
                  {keys.map((key) => (
                    <div key={key.id} style={{ border: `1px solid ${PP.line}`, borderRadius: 14, padding: 14, background: PP.surface, display: 'flex', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap' }}>
                      <div>
                        <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                          <strong>{key.name}</strong>
                          <span style={{ fontSize: 11, fontWeight: 800, color: key.environment === 'live' ? PP.green : PP.blue }}>{key.environment.toUpperCase()}</span>
                          <span style={{ fontSize: 11, fontWeight: 800, color: statusColor(key.status) }}>{key.status.toUpperCase()}</span>
                        </div>
                        <code style={{ display: 'block', marginTop: 6, color: PP.yellow, fontSize: 12, fontFamily: PP.mono }}>{key.masked_key}</code>
                        <div style={{ marginTop: 6, fontSize: 12, color: PP.text3 }}>
                          Created {formatDate(key.created_at)} · Last used {formatDate(key.last_used_at)}
                        </div>
                      </div>
                      {key.status === 'active' && (
                        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                          <button type="button" style={button('ghost')} onClick={() => handleRotateKey(key.id)}>Rotate</button>
                          <button type="button" style={button('danger')} onClick={() => handleRevokeKey(key.id)}>Revoke</button>
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </section>
          </div>
        )}

        {tab === 'usage' && (
          <div style={{ display: 'grid', gap: 16 }}>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(170px, 1fr))', gap: 12 }}>
              <StatCard title="Requests (30 days)" value={Number(analytics?.total_requests || 0).toLocaleString()} color={PP.yellow} />
              <StatCard title="Success rate" value={`${analytics?.success_rate ?? 0}%`} color={PP.green} />
              <StatCard title="Average response" value={`${analytics?.avg_response_time_ms ?? 0} ms`} color={PP.blue} />
              <StatCard title="Failed requests" value={Number(analytics?.failed_requests || 0).toLocaleString()} color={analytics?.failed_requests ? PP.red : PP.text} />
            </div>

            <section style={card}>
              <h2 style={{ margin: '0 0 12px', fontSize: 18 }}>Top endpoints</h2>
              {!analytics?.top_endpoints?.length ? (
                <p style={{ color: PP.text3, fontSize: 13 }}>No API requests logged yet.</p>
              ) : (
                <div style={{ display: 'grid', gap: 8 }}>
                  {analytics.top_endpoints.map((endpoint) => (
                    <div key={endpoint.path} style={{ display: 'flex', justifyContent: 'space-between', gap: 10, padding: '10px 12px', borderRadius: 10, background: PP.surface }}>
                      <code style={{ fontSize: 12, color: PP.yellow, wordBreak: 'break-all' }}>{endpoint.path}</code>
                      <span style={{ fontSize: 12, color: PP.text2, whiteSpace: 'nowrap' }}>{endpoint.requests} req · {endpoint.success_rate}%</span>
                    </div>
                  ))}
                </div>
              )}
            </section>

            <section style={card}>
              <h2 style={{ margin: '0 0 12px', fontSize: 18 }}>Recent requests</h2>
              {!analytics?.recent_logs?.length ? (
                <p style={{ color: PP.text3, fontSize: 13 }}>No requests logged yet.</p>
              ) : (
                <div style={{ overflowX: 'auto' }}>
                  <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 12 }}>
                    <thead>
                      <tr style={{ color: PP.text3, textAlign: 'left' }}>
                        <th style={{ padding: '8px 6px' }}>Time</th>
                        <th style={{ padding: '8px 6px' }}>Method</th>
                        <th style={{ padding: '8px 6px' }}>Endpoint</th>
                        <th style={{ padding: '8px 6px' }}>Status</th>
                        <th style={{ padding: '8px 6px' }}>Latency</th>
                      </tr>
                    </thead>
                    <tbody>
                      {analytics.recent_logs.map((log) => (
                        <tr key={log.id} style={{ borderTop: `1px solid ${PP.line}` }}>
                          <td style={{ padding: '8px 6px', color: PP.text2, whiteSpace: 'nowrap' }}>{formatDate(log.created_at)}</td>
                          <td style={{ padding: '8px 6px', color: PP.text }}>{log.method}</td>
                          <td style={{ padding: '8px 6px', color: PP.yellow }}>{log.endpoint}</td>
                          <td style={{ padding: '8px 6px', color: log.status_code >= 400 ? PP.red : PP.green, fontWeight: 800 }}>{log.status_code || '—'}</td>
                          <td style={{ padding: '8px 6px', color: PP.text2 }}>{log.latency_ms === null ? '—' : `${log.latency_ms} ms`}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </section>
          </div>
        )}

        {tab === 'billing' && (
          <div style={{ display: 'grid', gap: 16 }}>
            <section style={card}>
              <h2 style={{ margin: '0 0 12px', fontSize: 18 }}>Current plan</h2>
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: 12 }}>
                <div><div style={label}>Plan</div><strong>{plan?.name || developer?.plan_slug || '—'}</strong></div>
                <div><div style={label}>Monthly limit</div><strong>{plan?.request_limit === null ? 'Unlimited' : Number(plan?.request_limit || 0).toLocaleString()}</strong></div>
                <div><div style={label}>Rate limit</div><strong>{Number(plan?.rate_limit_per_minute || 0).toLocaleString()} req/min</strong></div>
                <div><div style={label}>Billing currency</div><strong>{developer?.billing_currency || 'USD'}</strong></div>
              </div>
              <div style={{ marginTop: 12, fontSize: 12, color: PP.text3 }}>
                Subscription: {dashboard?.subscription?.status || 'none'} · Period ends {formatDate(dashboard?.subscription?.current_period_end)}
              </div>
            </section>

            <section style={card}>
              <h2 style={{ margin: '0 0 12px', fontSize: 18 }}>Submit payment proof</h2>
              <p style={{ margin: '0 0 12px', color: PP.text2, fontSize: 13 }}>
                Transfer the plan fee, then submit the transfer reference here. Admin approval activates the plan.
              </p>
              {dashboard?.payment_settings?.bank_transfer_details && (
                <div style={{ background: PP.surface, borderRadius: 12, padding: 12, fontSize: 12, color: PP.text2, marginBottom: 12, lineHeight: 1.7 }}>
                  <div>Bank: {dashboard.payment_settings.bank_transfer_details.bank_name}</div>
                  <div>Account name: {dashboard.payment_settings.bank_transfer_details.account_name}</div>
                  <div>Account number: {dashboard.payment_settings.bank_transfer_details.account_number}</div>
                </div>
              )}
              <form onSubmit={handleSubmitPayment} style={{ display: 'grid', gap: 12 }}>
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: 12 }}>
                  <div>
                    <label style={label}>Plan</label>
                    <select style={input} value={paymentForm.planSlug} onChange={(event) => setPaymentForm((previous) => ({ ...previous, planSlug: event.target.value }))}>
                      {(plans.length ? plans : (dashboard?.plan ? [dashboard.plan] : [])).map((planItem) => (
                        <option key={planItem.slug} value={planItem.slug}>
                          {planItem.name} — {developer?.billing_currency === 'NGN' ? `₦${Number(planItem.price_ngn || 0).toLocaleString()}` : `$${Number(planItem.price_usd || 0).toLocaleString()}`}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <label style={label}>Payment method</label>
                    <select style={input} value={paymentForm.paymentMethod} onChange={(event) => setPaymentForm((previous) => ({ ...previous, paymentMethod: event.target.value }))}>
                      <option value="bank_transfer">Bank transfer</option>
                      <option value="flutterwave">Flutterwave</option>
                      <option value="paystack">Paystack</option>
                    </select>
                  </div>
                </div>
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: 12 }}>
                  <div>
                    <label style={label}>Payment reference</label>
                    <input style={input} value={paymentForm.proofReference} onChange={(event) => setPaymentForm((previous) => ({ ...previous, proofReference: event.target.value }))} required placeholder="Transfer or transaction reference" />
                  </div>
                  <div>
                    <label style={label}>Proof note (optional)</label>
                    <input style={input} value={paymentForm.proofName} onChange={(event) => setPaymentForm((previous) => ({ ...previous, proofName: event.target.value }))} placeholder="Receipt number or note" />
                  </div>
                </div>
                <button type="submit" style={{ ...button('primary'), justifySelf: 'start' }}>Submit payment proof</button>
              </form>
            </section>

            <section style={card}>
              <h2 style={{ margin: '0 0 12px', fontSize: 18 }}>Payment history</h2>
              {payments.length === 0 ? (
                <p style={{ color: PP.text3, fontSize: 13 }}>No payments submitted yet.</p>
              ) : (
                <div style={{ overflowX: 'auto' }}>
                  <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 12 }}>
                    <thead>
                      <tr style={{ color: PP.text3, textAlign: 'left' }}>
                        <th style={{ padding: '8px 6px' }}>Date</th>
                        <th style={{ padding: '8px 6px' }}>Plan</th>
                        <th style={{ padding: '8px 6px' }}>Amount</th>
                        <th style={{ padding: '8px 6px' }}>Reference</th>
                        <th style={{ padding: '8px 6px' }}>Status</th>
                      </tr>
                    </thead>
                    <tbody>
                      {payments.map((payment) => (
                        <tr key={payment.id} style={{ borderTop: `1px solid ${PP.line}` }}>
                          <td style={{ padding: '8px 6px', color: PP.text2, whiteSpace: 'nowrap' }}>{formatDate(payment.created_at)}</td>
                          <td style={{ padding: '8px 6px' }}>{payment.plan_name || payment.plan_slug}</td>
                          <td style={{ padding: '8px 6px' }}>{payment.currency} {Number(payment.amount || 0).toLocaleString()}</td>
                          <td style={{ padding: '8px 6px', color: PP.text2 }}>{payment.proof_reference || '—'}</td>
                          <td style={{ padding: '8px 6px', color: statusColor(payment.status), fontWeight: 800 }}>{payment.status}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </section>

            <section style={card}>
              <h2 style={{ margin: '0 0 12px', fontSize: 18 }}>Enterprise access</h2>
              <p style={{ margin: '0 0 12px', color: PP.text2, fontSize: 13 }}>
                Need higher limits, custom scopes, or a service agreement? Send a request to the PPOINT team.
              </p>
              <form onSubmit={handleSubmitEnterprise} style={{ display: 'grid', gap: 12 }}>
                <div>
                  <label style={label}>Expected monthly requests</label>
                  <input style={input} type="number" min="0" value={enterpriseForm.expectedMonthlyRequests} onChange={(event) => setEnterpriseForm((previous) => ({ ...previous, expectedMonthlyRequests: event.target.value }))} required placeholder="500000" />
                </div>
                <div>
                  <label style={label}>Use case</label>
                  <textarea style={{ ...input, minHeight: 90 }} value={enterpriseForm.useCase} onChange={(event) => setEnterpriseForm((previous) => ({ ...previous, useCase: event.target.value }))} required placeholder="Describe your integration and markets." />
                </div>
                <button type="submit" style={{ ...button('primary'), justifySelf: 'start' }}>Request enterprise access</button>
              </form>
              {enterpriseRequests.length > 0 && (
                <div style={{ marginTop: 14, display: 'grid', gap: 8 }}>
                  {enterpriseRequests.map((request) => (
                    <div key={request.id} style={{ background: PP.surface, borderRadius: 12, padding: 12, fontSize: 12 }}>
                      <div style={{ display: 'flex', justifyContent: 'space-between', gap: 10 }}>
                        <strong>{Number(request.expected_monthly_requests).toLocaleString()} req/month</strong>
                        <span style={{ color: statusColor(request.status), fontWeight: 800 }}>{request.status}</span>
                      </div>
                      <div style={{ color: PP.text2, marginTop: 6 }}>{request.use_case}</div>
                      {request.admin_notes && <div style={{ color: PP.text3, marginTop: 6 }}>Admin note: {request.admin_notes}</div>}
                    </div>
                  ))}
                </div>
              )}
            </section>
          </div>
        )}

        {tab === 'docs' && <DocsTab apiBase={apiBase} />}
      </div>
    </div>
  );
}

function DocsTab({ apiBase }) {
  const endpoints = [
    { method: 'GET', path: '/addresses/:code', scope: 'addresses:read', desc: 'Resolve a P-Point code to coordinates, entrance, and address details.' },
    { method: 'POST', path: '/addresses', scope: 'addresses:write', desc: 'Generate or enrich a P-Point from latitude and longitude.' },
    { method: 'POST', path: '/bulk/resolve', scope: 'bulk:read', desc: 'Resolve up to 50 P-Point codes in one request.' },
    { method: 'POST', path: '/route', scope: 'routes:read', desc: 'Calculate route distance, duration, geometry, and turn-by-turn steps.' },
    { method: 'POST', path: '/logistics/verify', scope: 'logistics:read', desc: 'Verify a P-Point for a delivery workflow and get a navigation URL.' },
    { method: 'GET', path: '/usage', scope: 'usage:read', desc: 'Read request count, quota, and recent request logs.' },
    { method: 'GET', path: '/me', scope: 'any valid key', desc: 'Inspect the authenticated developer, plan, key, and usage.' },
  ];

  return (
    <div style={{ display: 'grid', gap: 16 }}>
      <section style={card}>
        <h2 style={{ margin: '0 0 10px', fontSize: 18 }}>Authentication</h2>
        <p style={{ margin: '0 0 10px', color: PP.text2, fontSize: 13 }}>
          Base URL: <code style={{ color: PP.yellow }}>{apiBase}</code>. Send your key in the <code style={{ color: PP.yellow }}>X-API-Key</code> header.
          You can also send it as <code style={{ color: PP.yellow }}>Authorization: Bearer pk_live_...</code>.
        </p>
        <pre style={{ margin: 0, padding: 14, borderRadius: 12, background: PP.bg, color: PP.green, overflowX: 'auto', maxWidth: '100%', boxSizing: 'border-box', fontSize: 12, fontFamily: PP.mono }}>
{`# Resolve a P-Point
curl "${apiBase}/addresses/PPT-NG-LAG-IKD-1234" \\
  -H "X-API-Key: YOUR_API_KEY"

# Create a P-Point
curl -X POST "${apiBase}/addresses" \\
  -H "X-API-Key: YOUR_API_KEY" \\
  -H "Content-Type: application/json" \\
  -d '{"latitude":6.599475,"longitude":3.34889,"building_name":"My Shop"}'

# Calculate a route
curl -X POST "${apiBase}/route" \\
  -H "X-API-Key: YOUR_API_KEY" \\
  -H "Content-Type: application/json" \\
  -d '{"start_lat":6.599475,"start_lng":3.34889,"end_lat":6.6012,"end_lng":3.3505,"mode":"car"}'`}
        </pre>
      </section>

      <section style={card}>
        <h2 style={{ margin: '0 0 12px', fontSize: 18 }}>Endpoints</h2>
        <div style={{ display: 'grid', gap: 8 }}>
          {endpoints.map((endpoint) => (
            <div key={`${endpoint.method}-${endpoint.path}`} style={{ display: 'flex', gap: 12, alignItems: 'flex-start', padding: '10px 0', borderTop: `1px solid ${PP.line}` }}>
              <span style={{ minWidth: 48, textAlign: 'center', padding: '3px 6px', borderRadius: 6, fontSize: 10, fontWeight: 800, background: endpoint.method === 'GET' ? PP.blueSoft : PP.greenSoft, color: endpoint.method === 'GET' ? PP.blue : PP.green }}>{endpoint.method}</span>
              <div style={{ flex: 1 }}>
                <code style={{ fontSize: 12, color: PP.text, fontFamily: PP.mono }}>{endpoint.path}</code>
                <div style={{ fontSize: 12, color: PP.text2, marginTop: 4 }}>{endpoint.desc}</div>
                <div style={{ fontSize: 11, color: PP.text3, marginTop: 4 }}>Scope: {endpoint.scope}</div>
              </div>
            </div>
          ))}
        </div>
      </section>

      <section style={card}>
        <h2 style={{ margin: '0 0 10px', fontSize: 18 }}>Rate limits and errors</h2>
        <div style={{ color: PP.text2, fontSize: 13, lineHeight: 1.7 }}>
          <div>Responses include <code style={{ color: PP.yellow }}>X-RateLimit-Limit</code>, <code style={{ color: PP.yellow }}>X-RateLimit-Remaining</code>, and <code style={{ color: PP.yellow }}>X-RateLimit-Reset</code>.</div>
          <div>Error bodies include a stable <code style={{ color: PP.yellow }}>code</code> such as <code>invalid_api_key</code>, <code>account_inactive</code>, <code>insufficient_scope</code>, <code>rate_limit_exceeded</code>, or <code>monthly_quota_exceeded</code>.</div>
          <div>401 = bad or missing key. 403 = inactive account or missing scope. 429 = rate or monthly limit reached. Retry after the <code style={{ color: PP.yellow }}>Retry-After</code> header value.</div>
        </div>
      </section>
    </div>
  );
}

export default function DevelopersPage() {
  const [token, setToken] = useState(() => {
    try {
      return localStorage.getItem(TOKEN_KEY) || '';
    } catch {
      return '';
    }
  });
  const [createdKey, setCreatedKey] = useState('');

  const handleAuthenticated = useCallback((nextToken, newKey) => {
    try {
      if (nextToken) localStorage.setItem(TOKEN_KEY, nextToken);
      else localStorage.removeItem(TOKEN_KEY);
    } catch {
      // Ignore storage failures.
    }
    setToken(nextToken || '');
    setCreatedKey(newKey || '');
  }, []);

  const handleLogout = useCallback(async () => {
    const current = token;
    handleAuthenticated('', '');
    if (current) {
      try {
        await api.post('/developers/logout', {}, { headers: { Authorization: `Bearer ${current}` } });
      } catch {
        // The local session is already cleared.
      }
    }
  }, [token, handleAuthenticated]);

  if (!token) {
    return <AuthPanel onAuthenticated={handleAuthenticated} />;
  }

  return <DeveloperDashboard token={token} onLogout={handleLogout} initialKey={createdKey} />;
}
