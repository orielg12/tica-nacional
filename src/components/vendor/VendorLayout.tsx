import { useState, useEffect, useMemo } from 'react';
import { Outlet, useNavigate, useLocation } from 'react-router-dom';
import { Menu, X, ShoppingCart, List, LogOut, Trophy, CalendarDays, Banknote, Sparkles, Trash2, Sun, Moon } from 'lucide-react';
import { useStore } from '../../store/useStore';
import { ThemeContext } from '../../context/ThemeContext';

export default function VendorLayout() {
  const store = useStore();
  const [isDrawerOpen, setIsDrawerOpen] = useState(false);
  const [isDarkMode, setIsDarkMode] = useState(() => {
    // Check localStorage first, then prefer system preference
    const saved = localStorage.getItem('go-theme');
    if (saved) return saved === 'dark';
    return window.matchMedia('(prefers-color-scheme: dark)').matches;
  });
  const navigate = useNavigate();
  const location = useLocation();

  const toggleDrawer = () => setIsDrawerOpen(!isDrawerOpen);
  const closeDrawer = () => setIsDrawerOpen(false);

  // Apply theme to document root
  useEffect(() => {
    document.documentElement.setAttribute('data-theme', isDarkMode ? 'dark' : 'light');
    document.documentElement.style.colorScheme = isDarkMode ? 'dark' : 'light';
    if (isDarkMode) {
      document.body.classList.add('dark');
      document.body.classList.remove('light');
    } else {
      document.body.classList.add('light');
      document.body.classList.remove('dark');
    }
    localStorage.setItem('go-theme', isDarkMode ? 'dark' : 'light');
  }, [isDarkMode]);

  useEffect(() => {
    closeDrawer();
  }, [location.pathname]);

  useEffect(() => {
    store.fetchUsers();
  }, []);

  useEffect(() => {
    if (!store.currentUser) {
      navigate('/login', { replace: true });
    }
  }, [store.currentUser, navigate]);

  const menuItems = [
    { name: 'Punto de Venta', icon: ShoppingCart, path: '/vendor/pos' },
    ...(store.currentUser?.allowPalet !== false ? [{ name: 'Venta de Palets', icon: ShoppingCart, path: '/vendor/palets' }] : []),
    ...(store.currentUser?.allowGranjita !== false ? [{ name: 'La Granjita 🐓', icon: ShoppingCart, path: '/vendor/granjita' }] : []),
    { name: 'Mis Tickets', icon: List, path: '/vendor/tickets' },
    { name: 'Agregar Impresora', icon: List, path: '/vendor/printer' },
    { name: 'Premios', icon: Trophy, path: '/vendor/results' },
    ...(store.enableVendorForecasts ? [{ name: 'Pronósticos', icon: Sparkles, path: '/vendor/forecasts' }] : []),
    { name: 'Consulta Sorteos', icon: CalendarDays, path: '/vendor/past-draws' },
    { name: 'Reporte de Ventas', icon: CalendarDays, path: '/vendor/sales' },
    { name: 'Cierre de Caja (Z)', icon: Banknote, path: '/vendor/close' },
    ...(store.currentUser?.username === 'vendedor1' ? [{ name: '🎨 Plantillas Sociales', icon: Sparkles, path: '/vendor/templates' }] : []),
  ];

  const activeCart = useMemo(() => {
    if (location.pathname === '/vendor/granjita') {
      return store.cart.filter(i => i.isGranjita);
    }
    if (location.pathname === '/vendor/palets') {
      return store.paletCart;
    }
    if (location.pathname === '/vendor/pos') {
      return store.cart.filter(i => !i.isGranjita && !i.isPalet);
    }
    return store.cart;
  }, [store.cart, store.paletCart, location.pathname]);

  const cartTotalDollar = useMemo(() => {
    return activeCart.reduce((sum, item) => {
      if (item.isPalet || location.pathname === '/vendor/palets') {
        const qty = Math.max(1, Math.floor(item.quantity || item.amount || 1));
        return sum + (qty * 1.00 * (item.lotteries?.length || 1));
      }
      return sum + (item.amount * (item.lotteries?.length || 1) * store.saleMode);
    }, 0);
  }, [activeCart, store.saleMode, location.pathname]);

  const hasCart = activeCart.length > 0;
  const isOnPOS = location.pathname === '/vendor/pos' || location.pathname === '/vendor/palets' || location.pathname === '/vendor/granjita';

  const handleClearCurrentCart = () => {
    if (window.confirm('¿Vaciar el carrito actual?')) {
      if (location.pathname === '/vendor/palets') {
        store.clearPaletCart();
      } else {
        activeCart.forEach(item => store.removeNumber(item.id));
      }
    }
  };

  // tc() helper: pick a class based on current theme
  const tc = (darkClass: string, lightClass: string) => isDarkMode ? darkClass : lightClass;
  // Header: en claro blanco puro y limpio sin plastas de color
  const headerBg   = tc('bg-slate-900 border-slate-800', 'bg-white border-b border-slate-200 shadow-sm');
  const headerText = tc('text-teal-400', 'text-blue-600');
  // Drawer: oscuro en dark, blanco limpio en light
  const drawerBg   = tc('bg-slate-900 border-slate-800', 'bg-white border-r border-slate-200');

  // Memoised context value to avoid unnecessary re-renders
  const themeCtx = useMemo(() => ({ isDarkMode, tc }), [isDarkMode]);

  return (
    <ThemeContext.Provider value={themeCtx}>
    <div className={`flex flex-col h-[100dvh] w-full overflow-hidden ${tc('bg-slate-950 text-white', 'bg-slate-50 text-slate-900')}`}>
      
      {/* HEADER BAR */}
      <header
        className={`flex-none ${headerBg} border-b flex items-center justify-between gap-2 z-20`}
        style={{
          paddingTop: 'var(--app-safe-top, 0px)',
          paddingLeft: 'calc(0.875rem + var(--app-safe-left, 0px))',
          paddingRight: 'calc(0.875rem + var(--app-safe-right, 0px))',
          minHeight: 'calc(56px + var(--app-safe-top, 0px))',
        }}
      >
        
        {/* LADO IZQUIERDO: Menu GO + Botón MODO separado */}
        <div className="flex items-center gap-2 min-w-0 shrink-0">
          <button onClick={toggleDrawer} className={`flex items-center gap-1.5 p-1 -ml-1 ${headerText} active:bg-slate-100 rounded-lg transition-colors`} aria-label="Abrir menú">
            <Menu size={24} />
            <span className="font-black text-base sm:text-lg tracking-wider">GO</span>
          </button>

          {/* BOTÓN MODO: en PALETS muestra precio fijo $1.00; en Tiempos alterna $0.20 / $0.25 */}
          {location.pathname === '/vendor/palets' ? (
            <div className={`px-2 py-1 text-[11px] sm:text-xs font-black tracking-wider border rounded-lg shadow-sm whitespace-nowrap ${
              isDarkMode ? 'bg-amber-950 border-amber-600 text-amber-300' : 'bg-amber-50 border-amber-300 text-amber-800'
            }`}>
              PALETS: $1.00
            </div>
          ) : (
            <button
              onClick={() => {
                const currentRounded = Math.round(store.saleMode * 100);
                const newMode = currentRounded === 20 ? 0.25 : 0.20;
                store.setSaleMode(newMode);
              }}
              className={`px-2 sm:px-2.5 py-1 text-[11px] sm:text-xs font-black tracking-wider border rounded-lg shadow-sm transition-all active:scale-95 whitespace-nowrap ${
                Math.round(store.saleMode * 100) === 25
                  ? 'bg-purple-900 border-purple-500 text-purple-100'
                  : isDarkMode
                    ? 'bg-slate-800 border-slate-600 text-teal-400'
                    : 'bg-blue-50 border-blue-200 text-blue-700 shadow-sm'
              }`}
              title="Toca para cambiar modo de venta"
            >
              MODO: ${store.saleMode.toFixed(2)}
            </button>
          )}
        </div>

        {/* CENTRO: MONTO TOTAL GRANDE - solo visible en POS/Palets cuando hay carrito */}
        <div className="flex items-center justify-center px-1 flex-1 min-w-0">
          {isOnPOS && hasCart ? (
            <div className={`flex items-center gap-1.5 sm:gap-2 px-2.5 sm:px-4 py-1 sm:py-1.5 rounded-lg max-w-full ${isDarkMode ? 'bg-emerald-950 border-2 border-emerald-600/70' : 'bg-emerald-50 border-2 border-emerald-300 shadow-sm'}`}>
              <span className={`hidden sm:inline text-[11px] font-bold uppercase tracking-widest ${isDarkMode ? 'text-emerald-400' : 'text-emerald-700'}`}>TOTAL</span>
              <span className={`text-xl sm:text-3xl font-black font-mono tracking-tight truncate ${isDarkMode ? 'text-emerald-300' : 'text-emerald-700'}`}>${cartTotalDollar.toFixed(2)}</span>
            </div>
          ) : null}
        </div>

        {/* LADO DERECHO: VACIAR CARRITO (solo en POS con carrito) */}
        <div className="flex items-center gap-2 shrink-0">
          {isOnPOS && hasCart ? (
            <button
              onClick={handleClearCurrentCart}
              className={`flex items-center gap-1 px-2 sm:px-2.5 py-1.5 border rounded-lg transition-colors active:scale-95 text-xs font-bold uppercase tracking-wider ${isDarkMode ? 'text-red-400 active:bg-red-900/40 bg-red-950/70 border-red-700/60' : 'text-red-600 active:bg-red-100 bg-red-50 border-red-200'}`}
              title="Vaciar Carrito"
            >
              <Trash2 size={15} />
              <span className="hidden xs:inline sm:inline text-[11px] font-black">VACIAR</span>
            </button>
          ) : (
            <div className="w-6 sm:w-8"></div>
          )}
        </div>

      </header>

      {/* DRAWER OVERLAY */}
      {isDrawerOpen && (
        <div 
          className="fixed inset-0 bg-black/70 z-30 transition-opacity backdrop-blur-sm"
          onClick={closeDrawer}
        />
      )}

      {/* DRAWER PANEL */}
      <div 
        className={`fixed top-0 left-0 h-full max-h-[100dvh] w-[min(280px,84vw)] ${drawerBg} border-r z-40 transform transition-transform duration-300 ease-in-out flex flex-col ${
          isDrawerOpen ? 'translate-x-0' : '-translate-x-full'
        }`}
        style={{ paddingLeft: 'var(--app-safe-left, 0px)' }}
      >
        <div
          className={`flex-none flex justify-between items-center border-b ${isDarkMode ? 'border-slate-800' : 'border-gray-200'}`}
          style={{
            paddingTop: 'calc(1rem + var(--app-safe-top, 0px))',
            paddingRight: '1.25rem',
            paddingBottom: '0.9rem',
            paddingLeft: '1.25rem',
          }}
        >
          <h2 className={`text-lg font-bold tracking-widest ${isDarkMode ? 'text-teal-400' : 'text-teal-600'}`} style={{ margin: 0 }}>MENÚ</h2>
          <button onClick={closeDrawer} className={`${isDarkMode ? 'text-gray-400 active:text-white' : 'text-gray-500 active:text-gray-900'}`} style={{ padding: '0.45rem' }} aria-label="Cerrar menú">
            <X size={22} />
          </button>
        </div>

        {/* MODO VENTA - dentro del drawer */}
        {(store.currentUser?.saleModeAccess === 'Ambos' || !store.currentUser?.saleModeAccess) && (
          <div
            className={`flex-none border-b ${isDarkMode ? 'border-slate-800' : 'border-gray-200'}`}
            style={{ padding: '0.85rem 1.25rem' }}
          >
            <p className={`text-[11px] uppercase tracking-wider font-bold ${isDarkMode ? 'text-gray-500' : 'text-gray-400'}`} style={{ marginBottom: '0.5rem' }}>Modo de Venta</p>
            <button
              onClick={() => {
                const currentRounded = Math.round(store.saleMode * 100);
                const newMode = currentRounded === 20 ? 0.25 : 0.20;
                store.setSaleMode(newMode);
              }}
              className={`w-full flex items-center justify-between rounded-xl font-bold text-sm border transition-colors ${
                Math.round(store.saleMode * 100) === 25
                  ? 'bg-purple-900 border-purple-500 text-purple-200 shadow-[0_0_10px_rgba(168,85,247,0.3)]'
                  : isDarkMode
                    ? 'bg-slate-800 border-gray-600 text-teal-400'
                    : 'bg-gray-100 border-gray-300 text-teal-600'
              }`}
              style={{ padding: '0.6rem 0.9rem' }}
            >
              <span>MODO: ${store.saleMode.toFixed(2)}</span>
              <span
                className={`text-xs rounded font-black ${Math.round(store.saleMode * 100) === 25 ? 'bg-purple-700 text-purple-100' : 'bg-teal-900/50 text-teal-300'}`}
                style={{ padding: '0.15rem 0.5rem' }}
              >
                {Math.round(store.saleMode * 100) === 25 ? 'ACTIVO' : 'CAMBIAR'}
              </span>
            </button>
          </div>
        )}

        <div
          className="flex-1 min-h-0 flex flex-col overflow-y-auto overscroll-contain touch-pan-y"
          style={{ padding: '1.25rem 0.875rem', gap: '0.875rem' }}
        >
          {menuItems.map((item, index) => {
            const isActive = location.pathname === item.path;
            return (
              <button
                key={index}
                onClick={() => {
                   navigate(item.path);
                }}
                className={`w-full flex items-center rounded-xl transition-colors border-l-4 shrink-0 ${
                  isActive 
                    ? isDarkMode 
                      ? 'border-teal-500 bg-teal-900/45 text-teal-300 font-black shadow-lg shadow-teal-900/20' 
                      : 'border-teal-600 bg-teal-50 text-teal-800 font-black shadow-sm'
                    : isDarkMode
                      ? 'border-transparent bg-slate-800/45 text-gray-200 active:bg-slate-800'
                      : 'border-transparent bg-slate-50 text-gray-700 active:bg-gray-100 border border-slate-100'
                }`}
                style={{ padding: '0.875rem 1rem', gap: '1rem' }}
              >
                <item.icon size={22} className={`shrink-0 ${isActive ? (isDarkMode ? "text-teal-400" : "text-teal-600") : (isDarkMode ? "text-gray-400" : "text-gray-500")}`} />
                <span className={`text-base leading-snug text-left ${isActive ? 'font-black' : 'font-medium'}`}>
                  {item.name}
                </span>
              </button>
            );
          })}
        </div>
        
        {/* FOOTER DEL DRAWER: Tema + Cerrar Sesión (con safe-area inferior para Android 3 botones/gestos) */}
        <div
          className={`flex-none border-t ${isDarkMode ? 'border-slate-800' : 'border-gray-200'} flex flex-col`}
          style={{
            padding: '1rem',
            paddingBottom: 'calc(1rem + var(--app-safe-bottom, 0px))',
            gap: '0.75rem',
          }}
        >
          {/* TOGGLE OSCURO/CLARO */}
          <button
            onClick={() => setIsDarkMode(!isDarkMode)}
            className={`w-full flex items-center justify-between rounded-lg border font-bold text-sm transition-colors ${
              isDarkMode
                ? 'bg-slate-800 border-slate-700 text-yellow-300 active:bg-slate-700'
                : 'bg-yellow-50 border-yellow-200 text-yellow-700 active:bg-yellow-100'
            }`}
            style={{ padding: '0.7rem 0.9rem' }}
          >
            <div className="flex items-center" style={{ gap: '0.5rem' }}>
              {isDarkMode ? <Moon size={18} className="text-blue-400" /> : <Sun size={18} className="text-yellow-500" />}
              <span>{isDarkMode ? 'Modo Oscuro' : 'Modo Claro'}</span>
            </div>
            <span
              className={`text-xs rounded font-black ${isDarkMode ? 'bg-blue-900/50 text-blue-300' : 'bg-yellow-200 text-yellow-700'}`}
              style={{ padding: '0.15rem 0.5rem' }}
            >
              {isDarkMode ? '🌙' : '☀️'}
            </span>
          </button>

          <button
            onClick={() => {
              useStore.getState().logout();
              navigate('/login', { replace: true });
            }}
            className={`w-full flex items-center justify-center rounded-lg transition-colors font-bold ${isDarkMode ? 'text-red-400 bg-red-950/30 active:bg-red-900/50' : 'text-red-600 bg-red-50 active:bg-red-100 border border-red-200'}`}
            style={{ padding: '0.7rem 0.9rem', gap: '0.5rem' }}
          >
            <LogOut size={18} /> Cerrar Sesión
          </button>
        </div>
      </div>

      {/* MAIN CONTENT AREA */}
      <main
        className={`flex-1 min-h-0 w-full overflow-y-auto relative ${isDarkMode ? 'bg-slate-950 text-slate-100' : 'bg-white text-slate-900'}`}
        style={{
          paddingLeft: 'var(--app-safe-left, 0px)',
          paddingRight: 'var(--app-safe-right, 0px)',
        }}
      >
        <Outlet />
      </main>

    </div>
    </ThemeContext.Provider>
  );
}
