import {
  Activity,
  Bell,
  BrainCircuit,
  Camera,
  Cloud,
  CloudCheck,
  Coins,
  History,
  ImagePlus,
  LayoutDashboard,
  Loader2,
  LogIn,
  LogOut,
  Moon,
  PanelLeftClose,
  Settings,
  Sparkles,
  Sun,
  Trash2,
  User as UserIcon,
  Wallet,
  X,
} from 'lucide-react';
import { useRef, useState } from 'react';
import type { User } from '../firebase.ts';
import { PWAInstallButton } from './PWAInstallButton.tsx';

export type SidebarNavTab =
  | 'painel'
  | 'monitor'
  | 'carteira'
  | 'historico'
  | 'ativos'
  | 'autoestudo'
  | 'alertas';

interface LeftSidebarProps {
  activeTab: SidebarNavTab;
  onSelectTab: (tab: SidebarNavTab) => void;
  hidden: boolean;
  onHide: () => void;
  unreadAlertsCount: number;
  cloudUser: User | null;
  authReady: boolean;
  authBusy: boolean;
  onSignIn: () => void;
  onSignOut: () => void;
  isDark: boolean;
  onToggleTheme: () => void;
  isStudying: boolean;
  canStudy: boolean;
  onRunStudy: () => void;
  avatarDataUrl: string | null;
  backgroundDataUrl: string | null;
  onChangeAvatar: (dataUrl: string | null) => void;
  onChangeBackground: (dataUrl: string | null) => void;
  profileOpen?: boolean;
  onSetProfileOpen?: (open: boolean) => void;
}

async function compressImageFile(
  file: File,
  maxDim: number,
  quality: number
): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('Não foi possível ler a imagem selecionada.'));
    reader.onload = () => {
      const img = new Image();
      img.onerror = () => reject(new Error('Formato de imagem inválido.'));
      img.onload = () => {
        const ratio = Math.min(1, maxDim / Math.max(img.width || 1, img.height || 1));
        const targetW = Math.max(1, Math.round((img.width || maxDim) * ratio));
        const targetH = Math.max(1, Math.round((img.height || maxDim) * ratio));
        const canvas = document.createElement('canvas');
        canvas.width = targetW;
        canvas.height = targetH;
        const ctx = canvas.getContext('2d');
        if (!ctx) {
          resolve(String(reader.result || ''));
          return;
        }
        ctx.drawImage(img, 0, 0, targetW, targetH);
        resolve(canvas.toDataURL('image/jpeg', quality));
      };
      img.src = String(reader.result || '');
    };
    reader.readAsDataURL(file);
  });
}

export function LeftSidebar({
  activeTab,
  onSelectTab,
  hidden,
  onHide,
  unreadAlertsCount,
  cloudUser,
  authReady,
  authBusy,
  onSignIn,
  onSignOut,
  isDark,
  onToggleTheme,
  isStudying,
  canStudy,
  onRunStudy,
  avatarDataUrl,
  backgroundDataUrl,
  onChangeAvatar,
  onChangeBackground,
  profileOpen,
  onSetProfileOpen,
}: LeftSidebarProps) {
  const [internalProfileOpen, setInternalProfileOpen] = useState(false);
  const isProfileModalOpen = profileOpen ?? internalProfileOpen;
  const setProfileModalOpen = onSetProfileOpen ?? setInternalProfileOpen;
  const [uploadError, setUploadError] = useState<string | null>(null);
  const avatarInputRef = useRef<HTMLInputElement | null>(null);
  const bgInputRef = useRef<HTMLInputElement | null>(null);

  const effectiveAvatar = avatarDataUrl || cloudUser?.photoURL || null;
  const firstName =
    cloudUser?.displayName?.trim().split(/\s+/)[0] ||
    (cloudUser?.email ? cloudUser.email.split('@')[0] : null) ||
    'Perfil';

  const navItems: Array<{
    id: SidebarNavTab;
    label: string;
    icon: typeof LayoutDashboard;
    badge?: number;
  }> = [
    { id: 'painel', label: 'Painel', icon: LayoutDashboard },
    { id: 'monitor', label: 'Monitor', icon: Activity },
    { id: 'carteira', label: 'Carteira', icon: Wallet },
    { id: 'historico', label: 'Histórico', icon: History },
    { id: 'ativos', label: 'Ativos', icon: Coins },
    { id: 'autoestudo', label: 'Estudos', icon: BrainCircuit },
    {
      id: 'alertas',
      label: 'Alertas',
      icon: Bell,
      badge: unreadAlertsCount > 0 ? unreadAlertsCount : undefined,
    },
  ];

  async function handleAvatarPick(file?: File | null) {
    if (!file) return;
    setUploadError(null);
    try {
      const compressed = await compressImageFile(file, 320, 0.86);
      onChangeAvatar(compressed);
    } catch (err: any) {
      setUploadError(err?.message || 'Erro ao processar foto.');
    }
  }

  async function handleBgPick(file?: File | null) {
    if (!file) return;
    setUploadError(null);
    try {
      const compressed = await compressImageFile(file, 1440, 0.82);
      onChangeBackground(compressed);
    } catch (err: any) {
      setUploadError(err?.message || 'Erro ao processar imagem de fundo.');
    }
  }

  function handleSelectTab(tab: SidebarNavTab) {
    onSelectTab(tab);
    if (typeof window !== 'undefined' && window.innerWidth < 768) {
      onHide();
    }
  }

  return (
    <>
      {/* Mobile / tablet soft backdrop when sidebar drawer is visible */}
      {!hidden && (
        <div
          aria-hidden="true"
          onClick={onHide}
          className="md:hidden fixed inset-0 z-30 bg-slate-950/45 backdrop-blur-[1px]"
        />
      )}

      {!hidden && (
        <aside
          aria-label="Navegação lateral principal"
          className="fixed top-0 left-0 bottom-0 w-[56px] z-40 flex flex-col justify-between border-r border-slate-200/80 dark:border-white/[0.08] bg-white/90 dark:bg-[#090D16]/90 backdrop-blur-xl select-none overflow-y-auto overflow-x-hidden"
        >
          {/* Top Brand + Collapse + Primary Tabs */}
          <div className="flex flex-col items-center pt-2 gap-1.5">
            <button
              type="button"
              onClick={onHide}
              title="Ocultar barra lateral"
              aria-label="Ocultar barra lateral"
              className="w-8 h-7 rounded-lg flex items-center justify-center text-slate-500 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white hover:bg-slate-100/80 dark:hover:bg-white/[0.06] transition-colors"
            >
              <PanelLeftClose className="w-3.5 h-3.5" />
            </button>

            <nav className="w-full flex flex-col items-stretch gap-0.5">
              {navItems.map((item) => {
                const Icon = item.icon;
                const isActive = activeTab === item.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => handleSelectTab(item.id)}
                    aria-current={isActive ? 'page' : undefined}
                    title={item.label}
                    className={`group relative w-full py-1.5 px-0.5 flex flex-col items-center justify-center gap-0.5 transition-all focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-sky-500 ${
                      isActive
                        ? 'bg-gradient-to-r from-sky-500/20 via-cyan-500/10 to-transparent text-sky-700 dark:text-white'
                        : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100 hover:bg-slate-100/70 dark:hover:bg-white/[0.04]'
                    }`}
                  >
                    {isActive && (
                      <span
                        aria-hidden="true"
                        className="absolute left-0 top-1 bottom-1 w-[3px] rounded-r-full bg-gradient-to-b from-cyan-300 via-sky-400 to-teal-400 shadow-[0_0_12px_rgba(56,189,248,0.9)]"
                      />
                    )}
                    <div className="relative">
                      <Icon
                        className={`w-[15px] h-[15px] transition-colors ${
                          isActive
                            ? 'text-sky-600 dark:text-cyan-300'
                            : 'text-slate-500 dark:text-slate-400 group-hover:text-slate-800 dark:group-hover:text-slate-200'
                        }`}
                      />
                      {item.badge !== undefined && (
                        <span className="absolute -top-1.5 -right-2 min-w-[14px] h-3.5 px-1 rounded-full bg-sky-600 dark:bg-cyan-500 text-[8.5px] font-mono font-bold text-white flex items-center justify-center leading-none">
                          {item.badge > 9 ? '9+' : item.badge}
                        </span>
                      )}
                    </div>
                    <span
                      className={`text-[9px] leading-tight text-center truncate max-w-[50px] ${
                        isActive ? 'font-semibold' : 'font-medium'
                      }`}
                    >
                      {item.label}
                    </span>
                  </button>
                );
              })}
            </nav>
          </div>

          {/* Bottom Tools (moved from top header): Estudar IA, Tema, App, Nuvem, Config & Avatar */}
          <div className="flex flex-col items-center pb-2.5 gap-0.5 pt-2 border-t border-slate-200/70 dark:border-white/[0.06]">
            {/* Estudar agora */}
            <button
              type="button"
              disabled={!canStudy || isStudying}
              onClick={onRunStudy}
              title={isStudying ? 'Estudando agora...' : 'Estudar mercado com IA agora'}
              aria-label="Estudar agora"
              className="w-full py-1.5 px-0.5 flex flex-col items-center justify-center gap-0.5 text-sky-700 dark:text-cyan-300 hover:bg-sky-500/10 disabled:opacity-45 transition-colors"
            >
              {isStudying ? (
                <Loader2 className="w-[15px] h-[15px] animate-spin" />
              ) : (
                <Sparkles className="w-[15px] h-[15px]" />
              )}
              <span className="text-[9px] font-semibold leading-tight">
                {isStudying ? 'Lendo' : 'Estudar'}
              </span>
            </button>

            {/* Theme toggle */}
            <button
              type="button"
              onClick={onToggleTheme}
              title={isDark ? 'Alternar para tema claro' : 'Alternar para tema escuro'}
              aria-label={isDark ? 'Alternar para tema claro' : 'Alternar para tema escuro'}
              className="w-full py-1.5 px-0.5 flex flex-col items-center justify-center gap-0.5 text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100 hover:bg-slate-100/70 dark:hover:bg-white/[0.04] transition-colors"
            >
              {isDark ? (
                <Sun className="w-[15px] h-[15px] text-amber-400" />
              ) : (
                <Moon className="w-[15px] h-[15px]" />
              )}
              <span className="text-[9px] font-medium leading-tight">Tema</span>
            </button>

            {/* PWA Install */}
            <PWAInstallButton compact />

            {/* Cloud sync status */}
            {authReady && (
              <button
                type="button"
                disabled={authBusy}
                onClick={() => {
                  if (cloudUser) {
                    setProfileModalOpen(true);
                  } else {
                    onSignIn();
                  }
                }}
                title={
                  cloudUser
                    ? `Nuvem sincronizada (${cloudUser.email ?? 'Conta Google'})`
                    : 'Sincronizar conta na nuvem'
                }
                aria-label="Sincronização em nuvem"
                className={`w-full py-1.5 px-0.5 flex flex-col items-center justify-center gap-0.5 transition-colors disabled:opacity-50 ${
                  cloudUser
                    ? 'text-emerald-600 dark:text-emerald-400 hover:bg-emerald-500/10'
                    : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100 hover:bg-slate-100/70 dark:hover:bg-white/[0.04]'
                }`}
              >
                {authBusy ? (
                  <Loader2 className="w-[15px] h-[15px] animate-spin" />
                ) : cloudUser ? (
                  <CloudCheck className="w-[15px] h-[15px]" />
                ) : (
                  <Cloud className="w-[15px] h-[15px]" />
                )}
                <span className="text-[9px] font-medium leading-tight">Nuvem</span>
              </button>
            )}

            {/* Configurações */}
            <button
              type="button"
              onClick={() => handleSelectTab('alertas')}
              title="Configurações & Robô 24/7"
              className={`w-full py-1.5 px-0.5 flex flex-col items-center justify-center gap-0.5 transition-colors ${
                activeTab === 'alertas'
                  ? 'text-sky-700 dark:text-cyan-300'
                  : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'
              }`}
            >
              <Settings className="w-[15px] h-[15px]" />
              <span className="text-[9px] font-medium leading-tight">Config.</span>
            </button>

            {/* User Photo Avatar */}
            <button
              type="button"
              onClick={() => setProfileModalOpen(true)}
              title="Perfil, foto e imagem de fundo"
              className="w-full px-0.5 pt-1 flex flex-col items-center justify-center gap-0.5 group focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-500 rounded-lg"
            >
              <div className="relative w-7 h-7 rounded-full overflow-hidden border border-slate-300 dark:border-white/15 bg-slate-100 dark:bg-[#131B2B] flex items-center justify-center shadow-sm group-hover:border-sky-400 transition-colors">
                {effectiveAvatar ? (
                  <img
                    src={effectiveAvatar}
                    alt={firstName}
                    className="w-full h-full object-cover"
                    referrerPolicy="no-referrer"
                  />
                ) : (
                  <UserIcon className="w-3.5 h-3.5 text-slate-500 dark:text-slate-400" />
                )}
                {cloudUser && (
                  <span
                    aria-hidden="true"
                    className="absolute bottom-0 right-0 w-2 h-2 rounded-full bg-emerald-500 ring-1 ring-white dark:ring-[#090D16]"
                  />
                )}
              </div>
              <span className="text-[9px] font-medium text-slate-700 dark:text-slate-300 group-hover:text-slate-950 dark:group-hover:text-white truncate max-w-[50px]">
                {firstName}
              </span>
            </button>
          </div>
        </aside>
      )}

      {/* Profile, Login & Background Photo Modal */}
      {isProfileModalOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/70 backdrop-blur-sm p-4"
          role="dialog"
          aria-modal="true"
          aria-label="Perfil, foto e papel de fundo"
          onClick={() => setProfileModalOpen(false)}
        >
          <div
            className="w-full max-w-md rounded-2xl border rd-card-ambient bg-white dark:bg-[#0D131E] shadow-2xl overflow-hidden"
            onClick={(e) => e.stopPropagation()}
          >
            <header className="px-5 py-4 border-b border-slate-200 dark:border-white/[0.08] flex items-center justify-between">
              <h2 className="text-base font-bold text-slate-900 dark:text-white">
                Perfil & Personalização
              </h2>
              <button
                type="button"
                onClick={() => setProfileModalOpen(false)}
                aria-label="Fechar"
                className="p-1.5 rounded-lg text-slate-500 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-white/10"
              >
                <X className="w-4 h-4" />
              </button>
            </header>

            <div className="p-5 space-y-5">
              {/* Account / Avatar preview */}
              <div className="flex items-center gap-4">
                <div className="relative w-16 h-16 rounded-full overflow-hidden border-2 border-sky-500/40 bg-slate-100 dark:bg-[#131B2B] flex items-center justify-center shrink-0">
                  {effectiveAvatar ? (
                    <img
                      src={effectiveAvatar}
                      alt={firstName}
                      className="w-full h-full object-cover"
                      referrerPolicy="no-referrer"
                    />
                  ) : (
                    <UserIcon className="w-7 h-7 text-slate-400" />
                  )}
                </div>

                <div className="flex-1 min-w-0 space-y-1">
                  {cloudUser ? (
                    <>
                      <p className="text-sm font-semibold text-slate-900 dark:text-white truncate">
                        {cloudUser.displayName || firstName}
                      </p>
                      <p className="text-xs font-mono text-slate-500 dark:text-slate-400 truncate flex items-center gap-1">
                        <CloudCheck className="w-3.5 h-3.5 text-emerald-500 shrink-0" />
                        {cloudUser.email}
                      </p>
                    </>
                  ) : (
                    <>
                      <p className="text-sm font-semibold text-slate-900 dark:text-white">
                        Conta Local
                      </p>
                      <p className="text-xs text-slate-500 dark:text-slate-400">
                        Entre com Google para sincronizar sua foto e carteira em todos os dispositivos.
                      </p>
                    </>
                  )}
                </div>
              </div>

              {/* Hidden file inputs */}
              <input
                ref={avatarInputRef}
                type="file"
                accept="image/*"
                className="hidden"
                onChange={(e) => {
                  void handleAvatarPick(e.target.files?.[0]);
                  e.target.value = '';
                }}
              />
              <input
                ref={bgInputRef}
                type="file"
                accept="image/*"
                className="hidden"
                onChange={(e) => {
                  void handleBgPick(e.target.files?.[0]);
                  e.target.value = '';
                }}
              />

              {/* Avatar photo controls */}
              <div className="rounded-xl border border-slate-200 dark:border-white/[0.08] bg-slate-50/70 dark:bg-white/[0.03] p-3.5 space-y-2.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-semibold text-slate-800 dark:text-slate-200">
                    Foto do Perfil
                  </span>
                  {avatarDataUrl && (
                    <button
                      type="button"
                      onClick={() => onChangeAvatar(null)}
                      className="inline-flex items-center gap-1 text-[11px] font-medium text-rose-600 dark:text-rose-400 hover:underline"
                    >
                      <Trash2 className="w-3 h-3" />
                      {cloudUser?.photoURL ? 'Usar foto do Google' : 'Remover'}
                    </button>
                  )}
                </div>
                <button
                  type="button"
                  onClick={() => avatarInputRef.current?.click()}
                  className="w-full inline-flex items-center justify-center gap-2 px-3 py-2 text-xs font-medium rounded-lg border border-slate-300 dark:border-white/10 bg-white dark:bg-[#111827] hover:bg-slate-100 dark:hover:bg-white/[0.06] text-slate-800 dark:text-slate-100 transition-colors"
                >
                  <Camera className="w-3.5 h-3.5 text-sky-600 dark:text-cyan-400" />
                  Escolher minha foto do perfil
                </button>
              </div>

              {/* Background photo controls */}
              <div className="rounded-xl border border-slate-200 dark:border-white/[0.08] bg-slate-50/70 dark:bg-white/[0.03] p-3.5 space-y-2.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-semibold text-slate-800 dark:text-slate-200">
                    Foto de Fundo do Site
                  </span>
                  {backgroundDataUrl && (
                    <button
                      type="button"
                      onClick={() => onChangeBackground(null)}
                      className="inline-flex items-center gap-1 text-[11px] font-medium text-rose-600 dark:text-rose-400 hover:underline"
                    >
                      <Trash2 className="w-3 h-3" />
                      Remover fundo
                    </button>
                  )}
                </div>

                {backgroundDataUrl && (
                  <div className="relative h-20 rounded-lg overflow-hidden border border-slate-300 dark:border-white/10">
                    <img
                      src={backgroundDataUrl}
                      alt="Prévia do fundo"
                      className="w-full h-full object-cover"
                    />
                    <div className="absolute inset-0 bg-slate-950/35 flex items-center justify-center">
                      <span className="text-[11px] font-medium text-white">Fundo ativo</span>
                    </div>
                  </div>
                )}

                <button
                  type="button"
                  onClick={() => bgInputRef.current?.click()}
                  className="w-full inline-flex items-center justify-center gap-2 px-3 py-2 text-xs font-medium rounded-lg border border-sky-300 dark:border-sky-500/30 bg-sky-50/80 dark:bg-sky-500/10 hover:bg-sky-100 dark:hover:bg-sky-500/20 text-sky-800 dark:text-cyan-200 transition-colors"
                >
                  <ImagePlus className="w-3.5 h-3.5" />
                  {backgroundDataUrl ? 'Trocar foto de fundo' : 'Colocar foto de fundo'}
                </button>
              </div>

              {uploadError && (
                <p className="text-xs text-rose-600 dark:text-rose-400">{uploadError}</p>
              )}

              {/* Auth Actions */}
              {authReady && (
                <div className="pt-2 border-t border-slate-200 dark:border-white/[0.08] flex items-center gap-2">
                  {cloudUser ? (
                    <>
                      <button
                        type="button"
                        disabled={authBusy}
                        onClick={() => onSignIn()}
                        className="flex-1 inline-flex items-center justify-center gap-1.5 px-3 py-2 text-xs font-medium rounded-lg border border-slate-300 dark:border-white/10 hover:bg-slate-100 dark:hover:bg-white/[0.06] text-slate-800 dark:text-slate-200 disabled:opacity-50"
                      >
                        <LogIn className="w-3.5 h-3.5 text-sky-600 dark:text-sky-400" />
                        Trocar conta
                      </button>
                      <button
                        type="button"
                        disabled={authBusy}
                        onClick={() => {
                          onSignOut();
                          setProfileModalOpen(false);
                        }}
                        className="inline-flex items-center justify-center gap-1.5 px-3 py-2 text-xs font-medium rounded-lg border border-rose-300 dark:border-rose-500/30 bg-rose-50 dark:bg-rose-500/10 hover:bg-rose-100 dark:hover:bg-rose-500/20 text-rose-700 dark:text-rose-300 disabled:opacity-50"
                      >
                        <LogOut className="w-3.5 h-3.5" />
                        Sair
                      </button>
                    </>
                  ) : (
                    <button
                      type="button"
                      disabled={authBusy}
                      onClick={() => onSignIn()}
                      className="w-full inline-flex items-center justify-center gap-2 px-4 py-2.5 text-xs font-semibold rounded-lg bg-gradient-to-r from-sky-600 via-cyan-600 to-teal-600 hover:from-sky-500 hover:via-cyan-500 hover:to-teal-500 text-white shadow-sm disabled:opacity-50"
                    >
                      <LogIn className="w-4 h-4" />
                      Entrar com Google
                    </button>
                  )}
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </>
  );
}
