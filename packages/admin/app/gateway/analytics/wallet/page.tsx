'use client';

import { useTranslations } from 'next-intl';
import { AdminPageTitle } from '@/components/admin-page-title';
import { Wallet } from './wallet';

export default function WalletPage() {
	const t = useTranslations('moonlightBilling');
	return <div className="admin-content-workspace min-w-0 space-y-5 p-4 sm:p-6 lg:p-8">
		<AdminPageTitle>{t('title')}</AdminPageTitle>
		<Wallet />
	</div>;
}
