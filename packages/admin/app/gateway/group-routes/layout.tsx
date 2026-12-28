import {
	AdminPassthroughLayout,
	adminNavMetadata,
} from "@/lib/admin-page-metadata";

export const generateMetadata = () => adminNavMetadata("groupRoutes");
export default AdminPassthroughLayout;
